import type { ElectronApplication, Locator, Page, TestInfo } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import zh from '../../../src/renderer/i18n/locales/zh-CN.json' with { type: 'json' }
import { test as application, expect, acceptance, sendAcceptanceMessage } from '../fixtures/acceptance-app'
import { collaboratorReceipt, type CollaboratorReceipt } from '../fixtures/acceptance-collaboration'
import { test as desktop, managementAcceptance, openManagedConversation, seedManagedConversation } from '../fixtures/acceptance-management'
import { createModelGate, initialUserInput } from '../fixtures/acceptance-model'
import { replyWithModelTool } from '../fixtures/acceptance-tool-discovery'
import { navigateToChat, navigateToSettings, setTheme } from '../fixtures/helpers'
import { openTeamWorkbench } from '../fixtures/team-workbench'

const minute = 60_000
const timeoutSentence = '{{name}} reached the {{minutes}}-minute time limit and stopped work for this turn.'
const adjust = 'Adjust turn time limit'
const label = 'Team member turn time limit'
const restartExplanation = 'Time limit in minutes for one team member’s turn. Changes take effect after Halo restarts.'
const retired = 'Chat session ended before the reply completed.'
const timeoutError = 'This team member reached the time limit for one turn.'
type Locale = 'en' | 'zh-CN'

function text(locale: Locale, key: string) {
  if (locale === 'en') return key
  const result = (zh as Record<string, string>)[key]
  expect(result, `${key} must have a Chinese translation`).toMatch(/\p{Script=Han}/u)
  return result
}

function notice(locale: Locale, name: string, minutes: number) {
  const sentence = text(locale, timeoutSentence).replace('{{name}}', name).replace('{{minutes}}', String(minutes))
  expect(sentence).toContain(name)
  expect(sentence).toContain(String(minutes))
  if (locale !== 'en') expect(sentence).toContain('分钟')
  return sentence
}

function ui(caseId: string, variant: Record<string, string>) {
  return { annotation: { type: 'acceptance', description: JSON.stringify({ caseId, variant, evidence: 'ui', mode: 'none' }) } }
}

async function capture(page: Page, info: TestInfo, name: string, subject: Locator) {
  await expect(subject).toBeInViewport({ ratio: 1 })
  const box = await subject.boundingBox()
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
  const path = info.outputPath(`${name}.png`)
  await page.screenshot({ path, animations: 'disabled' })
  await info.attach(name, { path, contentType: 'image/png' })
}

type RecordKind = 'local' | 'legacy' | 'remote-member'

async function savedMember(page: Page, app: ElectronApplication, kind: RecordKind, locale: Locale, joinedSurface?: 'room' | 'execution') {
  // IM tasks keep the execution record in team details; native tasks open the homepage conversation.
  await openTeamWorkbench(app, page, joinedSurface === 'execution' ? { readonlyKind: 'im' } : {})
  if (joinedSurface) {
    const detail = await page.evaluate(async () => {
      const result = await (globalThis as unknown as { halo: HaloAPI }).halo.teamGetDetail('render-team')
      if (!result.success || !result.data) throw new Error('The fixture team could not be read')
      return result.data as { team: { hostNodeId: string | null } }
    })
    detail.team.hostNodeId = 'teammate-host'
    await app.evaluate(({ ipcMain }, team) => {
      ipcMain.removeHandler('team:get-detail')
      ipcMain.handle('team:get-detail', () => ({ success: true, data: team }))
    }, detail)
  }
  const member = kind === 'remote-member' ? { id: 'remote', name: 'Remote Analyst' } : { id: 'research', name: 'Research' }
  const question = locale === 'en' ? 'Which notes should we review before Friday?' : '周五前需要先核对哪些记录？'
  const excerpt = locale === 'en' ? 'I checked the first two sources.' : '我已核对前两份资料。'
  await app.evaluate(({ ipcMain }, input) => {
    const { id, kind, question, excerpt, error, duration } = input
    const time = Date.now() - 30_000
    const prompt = { seq: 1, role: 'user', content: question }
    const reply = { seq: 2, role: 'assistant', content: excerpt, error }
    const rows = kind === 'remote-member' ? [prompt, { ...reply, teamTurnTimeoutMs: duration }] : [
      { ...prompt, id: 'member-question', timestamp: new Date(time).toISOString(), metadata: { teamTriggerKind: 'human_message' } },
      { ...reply, id: 'member-reply', timestamp: new Date(time + 1000).toISOString(), metadata: kind === 'legacy' ? {} : { teamTurnTimeoutMs: duration } },
    ]
    ipcMain.removeHandler('team:chat-messages')
    ipcMain.handle('team:chat-messages', (_event, { appId, epochId }) => ({ success: true, data: appId === id && epochId === 'epoch-0' ? rows : [] }))
  }, { ...member, kind, question, excerpt, duration: 12 * minute, error: kind === 'legacy' ? retired : timeoutError })
  const panel = page.getByRole('region', { name: text(locale, 'Task details'), exact: true })
  // The task panel may already have cached member histories before the fixture replaced them.
  await page.evaluate(locale => localStorage.setItem('halo-locale', locale), locale)
  await page.reload()
  await page.getByRole('button', { name: text(locale, 'Digital Humans'), exact: true }).first().click()
  const teams = page.getByRole('button', { name: /^Teams\b|^团队/ }).first()
  const heading = page.getByRole('heading', { name: 'Workbench review', exact: true, level: 1 })
  await expect(heading.or(teams).first()).toBeVisible()
  if (!await heading.isVisible()) {
    await teams.click()
    const card = page.getByRole('button', { name: /Workbench review/ }).first()
    await expect(heading.or(card).first()).toBeVisible()
    if (!await heading.isVisible()) await card.click()
  }
  if (!await panel.isVisible()) await page.getByRole('button', { name: /Product research/ }).first().click()
  if (joinedSurface === 'execution') {
    await panel.getByRole('region', { name: 'Team scene' }).getByRole('button', { name: /^Research · / }).click()
    await panel.getByRole('button', { name: 'Execution record', exact: true }).click()
    await panel.locator('summary').filter({ hasText: notice(locale, member.name, 12) }).click()
    const reply = panel.locator('[data-message-id="member-reply"]')
    await expect(reply.getByText(excerpt, { exact: true })).toBeVisible()
    return { room: panel, reply, name: member.name }
  }
  await panel.getByRole('button', { name: text(locale, 'Open conversation'), exact: true }).click()
  const room = page.getByRole('region', { name: text(locale, 'Conversation'), exact: true })
  const rail = room.getByRole('group', { name: text(locale, 'Team members'), exact: true })
  const memberButton = rail.getByRole('button', { name: new RegExp(`^${member.name}( · |$)`) })
  await memberButton.click()
  await expect(memberButton).toHaveAttribute('aria-pressed', 'true')
  await page.mouse.move(0, 0)
  const reply = room.locator('[data-message-id]').filter({ has: page.getByText(excerpt, { exact: true }) }).last()
  await expect(reply).toBeVisible()
  return { room, reply, name: member.name }
}

for (const appearance of ['en-dark', 'zh-light'] as const) {
  const locale = appearance === 'zh-light' ? 'zh-CN' : 'en'
  const theme = appearance === 'zh-light' ? 'light' : 'dark'
  for (const width of [1280, 390]) {
    desktop(`the saved timeout opens its focused setting (${appearance}, ${width}px)`, ui('teams.turn-limit.open-setting', { appearance, width: String(width) }), async ({ window, managementApp }, info) => {
      const { room, reply, name } = await savedMember(window, managementApp.app, 'local', locale)
      await window.setViewportSize({ width, height: width === 390 ? 844 : 900 })
      await setTheme(window, theme)
      const sentence = notice(locale, name, 12)
      await expect(room.getByText(sentence, { exact: true })).toHaveCount(1)
      await expect(reply.getByText(sentence, { exact: true })).toBeVisible()
      await expect(room).not.toContainText(timeoutError)
      const button = reply.getByRole('button', { name: text(locale, adjust), exact: true })
      await button.scrollIntoViewIfNeeded()
      await expect(reply.getByText(sentence, { exact: true })).toBeInViewport({ ratio: 1 })
      await capture(window, info, `member-${appearance}-${width}`, button)
      await button.click()
      const field = window.locator('#advanced').getByRole('spinbutton', { name: text(locale, label), exact: true })
      await expect(field).toBeFocused()
      await expect(field).not.toHaveValue('12')
      await expect(field).toHaveAccessibleDescription(text(locale, restartExplanation))
      await expect(window.getByText(text(locale, restartExplanation), { exact: true })).toBeInViewport()
      expect(await field.evaluate(node => getComputedStyle(node).boxShadow)).not.toBe('none')
      await capture(window, info, `setting-${appearance}-${width}`, field)
    })
  }
}

for (const record of ['legacy', 'remote-member'] as const) {
  desktop(`a ${record} reply does not offer local timeout settings`, ui('teams.turn-limit.no-local-action', { record }), async ({ managementApp, window }) => {
    const { room, reply, name } = await savedMember(window, managementApp.app, record, 'en')
    await expect(reply.getByText(record === 'legacy' ? 'This reply was interrupted.' : notice('en', name, 12), { exact: true })).toBeVisible()
    await expect(room.getByRole('button', { name: adjust, exact: true })).toHaveCount(0)
    await expect(room).not.toContainText(retired)
    await expect(room).not.toContainText(timeoutError)
    if (record === 'legacy') await expect(room).not.toContainText(/time limit|timed out/i)
    else {
      await expect(room.getByRole('textbox')).toHaveCount(0)
      await expect(room.getByText('Remote Analyst is Taylor’s digital human. To ask it something, tell Lead.', { exact: true })).toBeVisible()
    }
  })
}

for (const surface of ['room', 'execution'] as const) {
  desktop(`a local member in a joined office opens its limit from ${surface}`, ui('teams.turn-limit.joined-office', { surface }), async ({ managementApp, window }) => {
    const { reply: work, name } = await savedMember(window, managementApp.app, 'local', 'en', surface)
    await expect(work.getByText(notice('en', name, 12), { exact: true })).toBeVisible()
    await work.getByRole('button', { name: adjust, exact: true }).click()
    await expect(window.getByRole('spinbutton', { name: label, exact: true })).toBeFocused()
  })
}

desktop('a saved ordinary reply keeps its non-team interruption card', managementAcceptance('teams.turn-limit.ordinary-history'), async ({ window }) => {
  const entries = [{ role: 'user', content: 'Review the sample notes.' }, { role: 'assistant', content: 'I checked the first page.', error: retired }]
  const conversation = await seedManagedConversation(window, 'halo-temp', 'Review sample notes', entries)
  expect(conversation.messages.at(-1)).toMatchObject({ error: retired })
  await window.reload()
  await openManagedConversation(window, conversation.title)
  const row = window.locator(`[data-message-id="${conversation.messages.at(-1)!.id}"]`)
  await expect(row.getByText('Something went wrong', { exact: true })).toBeVisible()
  await expect(row.getByText(retired, { exact: true })).toBeVisible()
  await expect(row.getByRole('button', { name: adjust, exact: true })).toHaveCount(0)
})

application('a collaborator reaches the actual configured limit and the lead learns why', {
  annotation: [acceptance('teams.turn-limit.reaches-limit').annotation, acceptance('settings.execution.limit', { limit: 'duration' }).annotation],
}, async ({ acceptanceApp, window, model }, info) => {
  application.setTimeout(8 * minute)
  const limit = 5 * minute
  await navigateToSettings(window)
  const field = window.getByRole('spinbutton', { name: label, exact: true })
  await field.fill('5')
  await field.press('Tab')
  await expect.poll(() => window.evaluate(async () => {
    const config = await (globalThis as unknown as { halo: HaloAPI }).halo.getConfig()
    return (config.data as { agent?: { teamTurnTimeoutMs?: number } })?.agent?.teamTurnTimeoutMs
  })).toBe(limit)
  const page = await acceptanceApp.restart()
  await page.setViewportSize({ width: 1440, height: 900 })
  const name = 'Reviewer'
  const assignment = 'Check the sample notes for the Friday review.'
  const gate = createModelGate()
  const issues: string[] = []
  let member: CollaboratorReceipt | undefined
  let memberRequest: number | undefined
  model.respond(request => {
    if (initialUserInput(request).includes(assignment)) {
      memberRequest = request.sequence
      return { text: 'I have started reviewing the notes.', hold: gate.promise }
    }
    if (member) return { text: 'I will leave the remaining notes for later.' }
    const result = request.toolResults.find(item => item.id === 'create-reviewer')
    if (!result) return replyWithModelTool(request, 'spawn_agent', { name, prompt: assignment }, 'create-reviewer', issues)
    try { member = collaboratorReceipt(result) } catch (error) { issues.push(String(error)) }
    return { text: 'The reviewer has the notes.' }
  })
  try {
    await navigateToChat(page)
    const started = Date.now()
    const turn = await sendAcceptanceMessage(page, 'Ask a reviewer to check the notes for Friday.')
    await expect.poll(() => !!member && !!memberRequest, { timeout: 40_000 }).toBe(true)
    expect(issues).toEqual([])
    const scope = await page.evaluate(async id => {
      const result = await (globalThis as unknown as { halo: HaloAPI }).halo.teamCollabForConversation(id)
      if (!result.success || !result.data) throw new Error('The source has no saved collaboration')
      return result.data as { teamId: string; epochId: string; name: string }
    }, turn.conversationId)
    const target = { teamId: scope.teamId, epochId: scope.epochId, appId: member!.handle, spaceId: turn.spaceId }
    const stored = () => page.evaluate(async input => {
      const result = await (globalThis as unknown as { halo: HaloAPI }).halo.teamChatMessages(input)
      if (!result.success) throw new Error(`The member transcript is unavailable: ${result.error}`)
      return (result.data as Array<{ role: string; metadata?: { teamTurnTimeoutMs?: number } }>).filter(row => row.role === 'assistant' && row.metadata?.teamTurnTimeoutMs).map(row => row.metadata!.teamTurnTimeoutMs)
    }, target)
    await expect.poll(stored, { intervals: [1500, 4000], timeout: limit + 30_000 }).toEqual([limit])
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(limit)
    const sentence = notice('en', name, 5)
    const report = `${name} — reached the team member turn time limit (5 minutes)`
    await expect.poll(() => model.exchanges.filter(({ request }) => request.lastUserText.includes(report)).length, { timeout: 30_000 }).toBe(1)
    await expect(page.getByText('I will leave the remaining notes for later.', { exact: true })).toBeVisible()
    const summary = page.getByRole('group', { name: 'Team members', exact: true })
    const memberButton = summary.getByRole('button', { name: /^Reviewer · .*It didn’t finish in time$/ })
    await expect(memberButton).toBeVisible()
    // Delegating to a collaborator does not create a task on the board.
    const progress = summary.getByRole('button', { name: '1 ran into a problem · View team progress', exact: true })
    await expect(progress).toBeVisible()
    await expect(page.getByText(/Chat session ended before the reply completed\.|This team member reached the time limit for one turn\./)).toHaveCount(0)
    await info.attach('member-timeout', { body: JSON.stringify({ member: member!.name, limit, elapsed, recordedLimits: await stored(), memberRequest }), contentType: 'application/json' })
    await progress.click()
    await page.getByRole('button', { name: /^Collaboration record/ }).click()
    const record = page.getByRole('article').filter({ hasText: 'Member report' }).filter({ hasText: sentence })
    await expect(record.getByText(sentence, { exact: true })).toBeVisible()
    await memberButton.click()
    const room = page.getByRole('region', { name: 'Conversation', exact: true })
    const savedReply = room.locator('[data-message-id]').filter({ hasText: sentence })
    await expect(savedReply.getByText(sentence, { exact: true })).toBeVisible()
    const action = savedReply.getByRole('button', { name: adjust, exact: true })
    await expect(action).toBeVisible()
    await action.click()
    const setting = page.getByRole('spinbutton', { name: label, exact: true })
    await expect(setting).toHaveValue('5')
    await expect(setting).toBeFocused()
    await expect(setting).toBeInViewport()
  } finally { gate.release() }
})
