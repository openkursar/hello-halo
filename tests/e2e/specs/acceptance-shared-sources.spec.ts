import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import { test, expect } from '../fixtures/acceptance-remote'
import { managementAcceptance, seedManagedConversation, openManagedConversation } from '../fixtures/acceptance-management'
import { createAwareTeam, installTeammate } from '../fixtures/acceptance-team-awareness'
import { navigateToChat } from '../fixtures/helpers'

test.use({ firstLaunch: false })
if (!process.env.HALO_E2E_PACKAGED_APP) test.use({ productConfigPath: fileURLToPath(new URL('../../../product.example.json', import.meta.url)) })

test('a hidden pinned task returns to its mixed category on both clients', managementAcceptance('conversations.organize.shared-sources'), async ({ window, remote }) => {
  test.setTimeout(90000)
  const spaceId = 'halo-temp'
  const chat = await seedManagedConversation(window, spaceId, 'Filed notes', [{ role: 'user', content: 'Check the draft.' }])
  const control = await seedManagedConversation(window, spaceId, 'Outside notes', [{ role: 'user', content: 'Keep separate.' }])
  const appId = await installTeammate(window, spaceId, 'Editor', 'Review the draft.')
  const teammateAppId = await installTeammate(window, spaceId, 'Analyst', 'Check the figures.')
  const { team, intended } = await createAwareTeam(window, { spaceId, name: 'Reviewers', askerAppId: appId, askerRole: 'Editor', teammateAppId, teammateRole: 'Analyst', intendedLabel: 'Review draft', unrelatedLabel: 'Later review' })
  const taskKey = `team:${team.id}:${intended.epochId}`
  const personKey = await window.evaluate(async appId => {
    const result = await (window as unknown as { halo: HaloAPI }).halo.appSessionCreate({ appId })
    if (!result.success || !result.data) throw new Error('Missing native session')
    return result.data.conversationId
  }, appId)
  await window.reload()
  await openManagedConversation(window, control.title)
  await remote.login()
  const web = remote.page
  await navigateToChat(web)
  const row = (page: Page, key: string) => page.locator(`[data-row-key="${key}"]`)
  const task = (page: Page) => row(page, taskKey)
  const heading = (page: Page) => page.getByTitle('Draft review', { exact: true })
  await row(web, control.id).click()
  const result = await window.evaluate(async ({ spaceId, chatId, appId, personKey, teamId, epochId }) => {
    const api = (window as unknown as { halo: HaloAPI }).halo
    const snapshot = await api.getConversationCategories(spaceId)
    if (!snapshot.data || !('context' in snapshot.data)) throw new Error('Missing organization snapshot')
    const { context, revision } = snapshot.data
    return api.saveConversationCategories(spaceId, context, revision, {
      edit: { type: 'create', group: { id: 'draft', name: 'Draft review' } },
      moves: [
        { ref: { kind: 'chat', conversationId: chatId }, expected: null, categoryId: 'draft' },
        { ref: { kind: 'app', appId, conversationId: personKey }, expected: null, categoryId: 'draft' },
        { ref: { kind: 'team', teamId, epochId }, expected: null, categoryId: 'draft' },
      ],
    })
  }, { spaceId, chatId: chat.id, appId, personKey, teamId: team.id, epochId: intended.epochId })
  expect(result.success, result.error).toBe(true)
  for (const page of [window, web]) {
    await expect(heading(page)).toBeVisible()
    for (const key of [chat.id, personKey, taskKey]) await expect(row(page, key)).toBeVisible()
  }
  await heading(web).click()
  for (const key of [chat.id, personKey, taskKey]) {
    await expect(row(web, key)).toHaveCount(0)
    await expect(row(window, key)).toBeVisible()
  }
  await heading(web).click()
  await task(web).hover()
  await task(web).getByTitle('Pin', { exact: true }).click()
  await expect(task(window).getByTitle('Unpin', { exact: true })).toHaveCount(1)
  await task(window).hover()
  await task(window).getByTitle('More', { exact: true }).click()
  await window.getByRole('menuitem', { name: 'Hide from sidebar' }).click()
  for (const page of [window, web]) await expect(task(page)).toHaveCount(0)
  await web.getByRole('button', { name: 'Reviewers', exact: true }).click()
  await web.getByRole('button', { name: /^Hidden\s*1$/ }).click()
  const hidden = web.locator(`[data-source-item="${taskKey}"]`)
  await hidden.hover()
  await hidden.locator('..').getByTitle('More').click()
  await web.getByRole('menuitem', { name: 'Restore', exact: true }).click()
  for (const page of [window, web]) {
    await expect(task(page)).toBeVisible()
    await expect(task(page).getByTitle('Pin', { exact: true })).toHaveCount(1)
    await heading(page).click()
    for (const key of [chat.id, personKey, taskKey]) await expect(row(page, key)).toHaveCount(0)
    await expect(row(page, control.id)).toBeVisible()
  }
})
