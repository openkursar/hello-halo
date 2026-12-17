/**
 * An older collaboration with installed members, opened the way a person opens one: from the
 * temporary team bar in the space conversation that coordinates it.
 *
 * It has exactly one conversation — the room its coordinator talks to the team
 * in — so its team view is that task's progress and offers no task list, no way to
 * open a second conversation, and no way to create one. The seeded profile is a real
 * collaboration (see fixtures/team-collab.ts), so the room below is projected by
 * the same code that runs for a user.
 */

import { test, expect, COLLAB_CONVERSATION_TITLE, COLLAB_MEMBER_NAME, COLLAB_TEAM_NAME } from '../fixtures/team-collab'
import { openCollaborationTeamView, setTheme, waitForHomePage } from '../fixtures/helpers'

test.setTimeout(60000)

test.describe('repaired collaboration history', () => {
  test.use({ legacySaved: true })

  test('desktop IPC refuses every new input to the unsealed source task while retaining reads and stops', async ({ window, collaboration }) => {
    await waitForHomePage(window)
    const result = await window.evaluate(async ({ teamId, roomId, memberAppId }) => {
      const api = (window as any).halo
      const detail = await api.teamGetDetail(teamId)
      const tasks = (await api.teamListConversations(teamId)).data
      const conversationId = `app-chat:${memberAppId}:team:${teamId}:${roomId}`
      const input = { appId: memberAppId, spaceId: 'halo-temp', conversationId, message: 'Must not start new work' }
      const sends = [
        await api.appChatSend(input),
        await api.appChatInject(input),
        await api.teamSendToMember({ teamId, appId: memberAppId, epochId: roomId, message: input.message }),
      ]
      const history = await api.appChatTranscript(input)
      const stop = await api.appChatStop(memberAppId, conversationId)
      const memberStop = await api.teamStopMember({ teamId, appId: memberAppId, epochId: roomId })
      const newTask = await api.teamOpenConversation({ teamId, title: 'Independent new work' })
      return { detail, tasks, sends, history, stop, memberStop, newTask }
    }, collaboration)
    expect(result.detail.success).toBe(true)
    expect(result.detail.data.legacyCoordinator).toBeUndefined()
    expect(result.tasks.find((task: { epochId: string }) => task.epochId === collaboration.roomId)?.readonly).toBe(true)
    for (const response of result.sends) expect(response).toMatchObject({ success: false, error: 'This task is read-only.' })
    expect(result.history.success).toBe(true)
    expect(result.history.data.messages).toEqual([])
    expect(result.stop.success).toBe(true)
    expect(result.memberStop.success).toBe(true)
    expect(result.newTask.success).toBe(true)
    expect(result.newTask.data.epochId).not.toBe(collaboration.roomId)
  })
})

test('keeping an older collaboration reuses its installed members without transferring the current task', async ({ window, collaboration }) => {
  await waitForHomePage(window)
  await window.getByText(COLLAB_CONVERSATION_TITLE, { exact: true }).first().click()
  await openCollaborationTeamView(window)
  await expect(window.getByRole('button', { name: 'View coordinator’s work in this task', exact: true })).toHaveCount(0)
  await window.getByRole('button', { name: 'Keep this team', exact: true }).click()
  const savedLink = window.getByRole('button', { name: 'Open saved team', exact: true })
  await expect(savedLink).toBeVisible()
  await expect(window.getByText('Temporary team', { exact: true }).filter({ visible: true }).first()).toBeVisible()
  await expect(window.getByRole('heading', { name: COLLAB_CONVERSATION_TITLE, exact: true })).toBeVisible()

  const saved = await window.evaluate(async teamId => {
    const api = (window as any).halo
    const original = (await api.teamGetDetail(teamId)).data
    const result = (await api.teamGetDetail(original.team.savedTeamId)).data
    const tasks = (await api.teamListConversations(result.team.id)).data
    return { sourceId: original.team.id, sourceTemporary: original.team.ephemeral, sourceLead: original.team.leadAppId,
      savedId: result.team.id, savedTemporary: result.team.ephemeral, lead: result.team.leadAppId,
      members: result.members.map((member: { appId: string }) => member.appId), taskCount: tasks.length }
  }, collaboration.teamId)
  expect(saved.sourceTemporary).toBe(true)
  expect(saved.savedTemporary).toBe(false)
  expect(saved.savedId).not.toBe(saved.sourceId)
  expect(saved.members).not.toContain(saved.sourceLead)
  expect(saved.members).toContain(collaboration.memberAppId)
  expect(saved.taskCount).toBe(0)
  expect(saved.lead).not.toBe(saved.sourceLead)

  // The saved team opens as a team page of its own, with none of the source task's work.
  await savedLink.click()
  await expect(window.getByRole('heading', { name: COLLAB_CONVERSATION_TITLE, exact: true })).toHaveCount(0)
  await window.screenshot({ path: 'tests/e2e/results/team-saved-configuration.png' })
  await window.setViewportSize({ width: 375, height: 812 })
  expect(await window.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
  await window.screenshot({ path: 'tests/e2e/results/team-saved-configuration-mobile.png' })
})

test('a collaboration is one room: no task list, no task to create', { annotation: { type: 'acceptance', description: "{\"caseId\":\"teams.collaboration.single-room\",\"evidence\":\"app-e2e\",\"mode\":\"none\",\"variant\":{}}" } }, async ({ window }) => {
  await waitForHomePage(window)

  await window.getByText(COLLAB_CONVERSATION_TITLE, { exact: true }).first().click()
  await expect(window.getByRole('group', { name: 'Team members', exact: true }).getByRole('button', { name: COLLAB_MEMBER_NAME })).toBeVisible()
  await openCollaborationTeamView(window)

  // The collaboration's page is its one task's progress: the one action it offers is
  // keeping the team, and there is no task list to search, filter, pick from or create into.
  await expect(window.getByRole('heading', { name: COLLAB_CONVERSATION_TITLE, exact: true })).toBeVisible()
  await expect(window.getByRole('button', { name: 'Keep this team', exact: true })).toBeVisible()
  await expect(window.getByRole('button', { name: COLLAB_MEMBER_NAME, exact: true }).first()).toBeVisible()
  await expect(window.getByRole('searchbox', { name: 'Search tasks' })).toHaveCount(0)
  await expect(window.getByRole('button', { name: 'New task', exact: true })).toHaveCount(0)
  await expect(window.getByRole('button', { name: 'Start task', exact: true })).toHaveCount(0)
  await window.screenshot({ path: 'tests/e2e/results/team-collab-desktop.png' })

  await window.setViewportSize({ width: 375, height: 812 })
  expect(await window.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBeTruthy()
  await window.screenshot({ path: 'tests/e2e/results/team-collab-mobile.png' })
})

const reports = [
  { summary: 'Tier comparison is done', content: 'Basic is 12 per seat, Pro is 20 per seat. Pro adds audit logs.' },
  { summary: 'Two competitors priced below us', content: 'Both undercut Basic by about 15%; neither offers audit logs.' },
]

for (const width of [1280, 390]) {
  test(`read team reports in a reply's work process (${width}px)`, {
    annotation: { type: 'acceptance', description: JSON.stringify({
      caseId: 'teams.collaboration.member-messages', evidence: 'app-e2e', mode: 'none', variant: { viewport: String(width) },
    }) },
  }, async ({ window, collaboration }, info) => {
    await waitForHomePage(window)
    const stored = await window.evaluate(async ({ collaboration, teamName, memberName, reports }) => {
      const api = (window as any).halo
      const { teamId, roomId, conversationId } = collaboration
      const add = async (message: Record<string, unknown>) => {
        const result = await api.addMessage('halo-temp', conversationId, message)
        if (!result.success) throw new Error(`Could not store message: ${result.error}`)
        return result.data as { id: string; timestamp: string }
      }
      const source = await api.createConversation('halo-temp', 'Pricing research')
      if (!source.success) throw new Error(source.error)
      const reply = await add({ role: 'assistant', content: 'The pricing comparison is ready.', thoughts: [
        { id: 'compare', type: 'text', timestamp: new Date().toISOString(), content: 'Checking the pricing reports.' },
      ] })
      const live = { inputMode: 'live', inputReplyId: reply.id }
      const relayed = await add({ role: 'system', source: 'cross-conversation', content: 'Use the 2026 sheet.',
        metadata: { ...live, fromConversationId: source.data.id, fromConversationTitle: 'Pricing research', summary: 'Competitor list is ready' } })
      const team = { ...live, teamId, teamName, epochId: roomId }
      const messages = []
      for (const report of reports) {
        messages.push(await add({ role: 'system', source: 'team-message', content: report.content,
          metadata: { ...team, teamTriggerKind: 'message', fromMemberName: memberName, summary: report.summary } }))
      }
      const notice = await add({ role: 'system', source: 'team-message', content: 'Internal turn-end report',
        metadata: { ...team, teamTriggerKind: 'member_stopped', fromMemberName: null } })
      return { relayed, messages, notice }
    }, { collaboration, teamName: COLLAB_TEAM_NAME, memberName: COLLAB_MEMBER_NAME, reports })

    await window.reload()
    await waitForHomePage(window)
    await window.getByText(COLLAB_CONVERSATION_TITLE, { exact: true }).first().click()
    await window.setViewportSize({ width, height: 844 })
    const work = window.getByRole('button', { name: /^Work process/ })
    await expect(work).toBeVisible()
    if (await work.getAttribute('aria-expanded') === 'false') await work.click()
    await window.getByRole('button', { name: /sent 3 messages/ }).click()
    const row = (id: string) => window.locator(`[data-message-id="${id}"]`)
    const reference = row(stored.relayed.id).getByRole('button', { expanded: false })
    await expect(reference).toContainText('Competitor list is ready')
    await expect(row(stored.notice.id)).toHaveCount(0)
    const rows = stored.messages.map(message => row(message.id))
    const capture = async (state: string) => {
      await window.mouse.move(0, 0)
      for (const theme of ['dark', 'light'] as const) {
        await setTheme(window, theme)
        expect(await window.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
        await window.screenshot({ path: info.outputPath(`member-messages-${width}-${theme}-${state}.png`), animations: 'disabled' })
      }
    }
    await rows[0].scrollIntoViewIfNeeded()
    await capture('collapsed')
    const aligned = (await reference.boundingBox())!
    let previous = aligned
    for (const [index, report] of reports.entries()) {
      const line = rows[index].getByRole('button', { expanded: false })
      await expect(line.locator('svg')).toBeVisible()
      await expect(line).toContainText(COLLAB_MEMBER_NAME)
      await expect(line).toContainText(report.summary)
      await expect(rows[index]).not.toContainText(report.content)
      await expect(rows[index].locator('.border')).toHaveCount(0)
      await expect(line).not.toContainText(/\bago\b/)
      const time = line.locator('time')
      await expect(time).toHaveAttribute('datetime', stored.messages[index].timestamp)
      await expect(time).toHaveText(/\d{1,2}:\d{2}/)
      await expect(time).toBeVisible({ visible: width >= 640 })
      const box = (await line.boundingBox())!
      expect(Math.abs(box.height - aligned.height)).toBeLessThanOrEqual(1)
      expect(Math.abs(box.x - aligned.x)).toBeLessThanOrEqual(1)
      expect(Math.abs(box.y - previous.y - previous.height)).toBeLessThanOrEqual(1)
      previous = box
    }

    const first = rows[0].getByRole('button', { expanded: false })
    const summary = first.getByText(reports[0].summary, { exact: true })
    const before = (await summary.boundingBox())!
    await first.hover()
    await expect(first.getByText('View', { exact: true })).toHaveCSS('opacity', '1')
    const after = (await summary.boundingBox())!
    expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(after.width - before.width)).toBeLessThanOrEqual(0.5)
    await first.click()
    await expect(rows[0].getByText(reports[0].content, { exact: true })).toBeVisible()
    await expect(rows[0].getByText('From team', { exact: true })).toBeVisible()
    await expect(rows[0].getByText('sent by a team member, not by you', { exact: true })).toBeVisible()
    await capture('expanded')
    await rows[0].getByRole('button', { name: COLLAB_TEAM_NAME, exact: true }).click()
    await expect(window.getByRole('heading', { name: COLLAB_CONVERSATION_TITLE, exact: true })).toBeVisible()
    await expect(window.getByRole('button', { name: 'Keep this team', exact: true })).toBeVisible()
  })
}
