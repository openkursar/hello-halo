import { test, expect } from '@playwright/test'
import { getAppEntryPath, createTestConfigDir, cleanupTestConfigDir, launchElectronApp } from '../fixtures/electron'
import { seedLongConversation } from '../fixtures/seed-conversation'
import { navigateToChat } from '../fixtures/helpers'

for (const viewport of ['desktop', 'dense', 'narrow']) {
  test(`revisit a question — ${viewport}`, {
    annotation: { type: 'acceptance', description: JSON.stringify({
      caseId: 'conversations.read.prompts', evidence: 'ui', mode: 'none', variant: { viewport },
    }) },
  }, async () => {
    test.setTimeout(60000)
    const entry = getAppEntryPath()
    const dir = createTestConfigDir(entry)
    const messageCount = viewport === 'desktop' ? 60 : 480
    const { messageIds } = seedLongConversation(dir, { messageCount, variety: 'mixed' })
    const app = await launchElectronApp(entry, dir)
    try {
      const page = await app.firstWindow()
      await page.waitForLoadState('domcontentloaded')
      await navigateToChat(page)
      await page.getByTestId('transcript-scroller').waitFor({ state: 'visible' })
      const cdp = await page.context().newCDPSession(page)
      const narrow = viewport === 'narrow'
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: narrow ? 390 : 1280, height: 844, deviceScaleFactor: 1, mobile: false,
      })
      const rail = page.getByTestId('prompt-navigation')
      const scroller = page.getByTestId('transcript-scroller')
      const preview = page.getByTestId('prompt-preview')
      const picker = page.getByRole('listbox')
      const distance = () => scroller.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)
      await expect(rail.getByRole('button')).toBeVisible()
      await scroller.evaluate(async el => {
        await Promise.all(el.getAnimations({ subtree: false }).concat(el.parentElement!.getAnimations()).map(a => a.finished))
      })
      await expect.poll(distance).toBeLessThanOrEqual(1)
      if (narrow) {
        await expect.poll(async () => {
          const button = await rail.getByRole('button').boundingBox()
          const body = await scroller.boundingBox()
          return !!button && !!body && button.y + button.height <= body.y
        }).toBe(true)
        await rail.getByRole('button').click()
      } else {
        const marks = rail.locator('[data-mark]')
        expect(await marks.count()).toBeLessThanOrEqual(48)
        await marks.nth(6).hover()
        await marks.nth(7).hover()
        expect(await preview.count()).toBe(0)
        await expect(preview).toContainText('Seeded question')
        await marks.first().hover()
        await expect(preview).toContainText('Seeded question #1 —')
        expect(await distance()).toBeLessThanOrEqual(1)
        await marks.first().click()
      }
      if (viewport !== 'desktop') {
        await expect(picker).toBeVisible()
        const search = page.getByRole('combobox', { name: 'Find my messages' })
        if (narrow) await expect(search).not.toBeFocused()
        else await expect(search).toBeFocused()
        await picker.evaluate(el => { el.scrollTop = 440 })
        await expect(picker.getByRole('option').filter({ hasText: 'Seeded question #21 —' })).toBeInViewport()
        await search.fill('Seeded answer')
        await expect(picker.getByRole('status')).toBeVisible()
        await expect(picker.getByRole('option')).toHaveCount(0)
        await search.fill('QUESTION #37')
        const firstHit = picker.getByRole('option').first()
        await expect(firstHit.locator('mark')).toHaveText('question #37')
        await expect(firstHit).toHaveText(/^19Seeded question #37/)
        await page.getByRole('button', { name: 'Clear search' }).click()
        await expect.poll(() => picker.evaluate(el => el.scrollTop)).toBe(440)
        await search.fill('question #37')
        // Navigate immediately, even before the delayed filter has run.
        await search.press('ArrowDown')
        await search.press('Enter')
        await expect(scroller.locator(`[data-message-id="${messageIds[370]}"]`)).toBeInViewport()
        if (narrow) await rail.getByRole('button').click()
        else await rail.locator('[data-mark]').first().click()
        await expect(search).toHaveValue('')
        if (narrow) await page.keyboard.press('Home')
        await picker.getByRole('option').filter({ hasText: narrow ? 'Seeded question #1 —' : 'Seeded question #3 —' }).click()
      }
      const target = messageIds[viewport === 'dense' ? 2 : 0]
      await expect(scroller.locator(`[data-message-id="${target}"]`)).toBeInViewport()
      await expect(preview).toHaveCount(0)
      await expect(picker).toHaveCount(0)
      if (viewport === 'dense') {
        expect(await scroller.locator('[data-transcript-index]').count()).toBeLessThan(100)
        // Skip the paging sentinels, as a scrollbar drag into the unvisited gap does.
        await scroller.evaluate(el => { el.scrollTop = el.scrollHeight * 0.55 })
        await expect.poll(() => scroller.evaluate(async el => {
          for (let frame = 0; frame < 8; frame++) await new Promise(requestAnimationFrame)
          const box = el.getBoundingClientRect()
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
          const row = hit?.closest<HTMLElement>('[data-transcript-index]:not([aria-hidden])')
          return Math.abs(Number(row?.dataset.transcriptIndex ?? -1) - 264)
        })).toBeLessThan(85)
      }
      if (narrow) await expect(rail.getByRole('button')).toBeFocused()
      await page.locator('button:has(svg.lucide-chevron-down).rounded-full.absolute').click()
      await expect.poll(distance).toBeLessThanOrEqual(1)
      await expect(scroller.locator(`[data-message-id="${messageIds.at(-1)}"]`)).toBeInViewport()
    } finally {
      await app.close()
      cleanupTestConfigDir(dir)
    }
  })
}
