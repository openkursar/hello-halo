import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'
import { setTheme } from './helpers'

export async function screenshots(page: Page, name: string, target: Locator, info: TestInfo) {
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
