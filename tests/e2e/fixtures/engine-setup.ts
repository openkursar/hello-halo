import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, type Locator, type Page } from '@playwright/test'
import { setTheme } from './helpers'

/** Where engine setup screenshots go; the screenshot tests are skipped when unset. */
export const engineSetupVisualOutput = process.env.HALO_ENGINE_SETUP_VISUAL_OUTPUT

/**
 * Screenshots dark and light at desktop and 390px width. `prepare` runs again
 * after every resize because menus re-render as sheets at phone width.
 */
export async function captureEngineSetup(page: Page, name: string, prepare: () => Promise<Locator>) {
  const output = resolve(engineSetupVisualOutput || 'tests/acceptance/output/engine-setup-visual')
  await mkdir(output, { recursive: true })
  for (const theme of ['dark', 'light'] as const) {
    await setTheme(page, theme)
    for (const viewport of [{ width: 1280, height: 860 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport)
      expect(await page.evaluate(() => window.innerWidth)).toBe(viewport.width)
      const target = await prepare()
      await target.evaluate(element => element.scrollIntoView({ block: 'start' }))
      await expect(target).toBeInViewport()
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
      expect(overflow, `${name}/${theme}/${viewport.width} horizontal overflow`).toBe(false)
      await page.screenshot({ path: resolve(output, `${name}-${theme}-${viewport.width}.png`) })
    }
  }
  await page.setViewportSize({ width: 1280, height: 860 })
}

/** Native select popups are drawn outside the page, so list the options inline for the picture. */
export async function listOptionsInline(select: Locator) {
  await select.evaluate(element => { (element as HTMLSelectElement).size = (element as HTMLSelectElement).options.length })
}

/**
 * After a jump into Settings the setup card must be open and on screen, and
 * stay there while the sections above it finish loading. Being in the viewport
 * ignores overlap, so the card's engine name is also hit-tested against
 * anything pinned on top of it, such as the section bar at phone width.
 */
export async function expectSetupCardInView(page: Page, panel: Locator) {
  const heading = panel.getByRole('heading', { level: 3 })
  const scan = panel.getByRole('button', { name: 'Scan for installations', exact: true })
  await expect(heading).toBeInViewport()
  await expect(scan).toBeInViewport()
  await page.waitForTimeout(1500)
  await expect(heading).toBeInViewport()
  await expect(scan).toBeInViewport()
  const titleUncovered = await panel.evaluate(element => {
    const card = element.closest('[role="group"]')
    const title = card?.querySelector('label p')
    if (!card || !title) return false
    const box = title.getBoundingClientRect()
    return card.contains(document.elementFromPoint(box.left + Math.min(box.width / 2, 12), box.top + box.height / 2))
  })
  expect(titleUncovered, 'The engine name at the top of the setup card must not be covered').toBe(true)
}

/** Unfolds a setup card's download options, which sit folded below the local installation actions. */
export async function openRuntimeDownload(panel: Locator) {
  if (await panel.getByText(/^Source settings/).isVisible()) return
  await panel.getByText(/^(Not installed\? Download recommended version .+|Download a version)$/).click()
  await expect(panel.getByText(/^Source settings/)).toBeVisible()
}
