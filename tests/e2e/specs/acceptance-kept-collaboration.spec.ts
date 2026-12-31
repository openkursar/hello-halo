import type { Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import type { TeamConversation, TeamDetail, TeamMember, EpochBoard } from '../../../src/shared/apps/team-types'
import {
  test, expect, acceptance, sendAcceptanceMessage, waitForAcceptanceIdle, readAcceptanceConversation,
} from '../fixtures/acceptance-app'
import { collaboratorReceipt, hasRetiredDailyTeamTool, type CollaboratorReceipt } from '../fixtures/acceptance-collaboration'
import { modelTool, type AcceptanceModel } from '../fixtures/acceptance-model'
import { openManagedConversation } from '../fixtures/acceptance-management'
import { navigateToChat } from '../fixtures/helpers'
import { openTeamCard } from '../fixtures/acceptance-team-pages'
import { selectTaskMember } from '../fixtures/acceptance-task-member'

type StoredMessage = { id: string; role: string; content: string }
type Collaboration = {
  detail: TeamDetail
  task: TeamConversation
  source: Awaited<ReturnType<typeof readAcceptanceConversation>>
  spaceId: string
  members: TeamMember[]
  roles: Map<string, MemberName>
}

const startMessage = 'Ask two reviewers to check the release schedule and the review checklist separately.'
const readyMessage = 'Both reviewers have reported their findings.'
const memberNames = ['Analyst', 'Reviewer'] as const
type MemberName = typeof memberNames[number]
const reviews = {
  Analyst: { assignment: 'Check whether the release schedule includes a buffer.', reply: 'The schedule allows two extra days.' },
  Reviewer: { assignment: 'Check whether the review checklist names an approver.', reply: 'The checklist names the project owner.' },
}

function scriptCollaboration(model: AcceptanceModel) {
  const created = new Map<MemberName, CollaboratorReceipt>()
  const errors: string[] = []
  model.respond(request => {
    if (hasRetiredDailyTeamTool(request)) errors.push('A retired daily team tool was advertised.')
    const introduction = request.lastUserText.match(/Confirm you are reachable after restart, ([^.]+)\./)
    if (introduction) return { text: `${introduction[1]} is reachable in the retained task.` }
    if (request.text.includes(startMessage)) {
      for (const member of memberNames) {
        const id = `create-${member}`
        const receipt = request.toolResults.find(result => result.id === id)
        if (!receipt) return { tools: [modelTool(request, 'spawn_agent', {
          name: member,
          prompt: reviews[member].assignment,
        }, id)] }
        try { created.set(member, collaboratorReceipt(receipt)) }
        catch (error) { errors.push(String(error)); return { text: 'The reviewer could not be created.' } }
      }
      const ready = memberNames.every(member => request.text.includes(reviews[member].reply))
      return { text: ready ? (request.text.includes(readyMessage) ? 'Both reviews are complete.' : readyMessage) : 'The reviews are underway.' }
    }
    const pending = memberNames.find(member => request.text.includes(reviews[member].assignment))
    if (pending) return { text: reviews[pending].reply }
    errors.push(`Unexpected retained-collaboration model request ${request.sequence}`)
    return { text: 'No matching fixture work.' }
  })
  return { created, errors }
}

type CollaborationScript = ReturnType<typeof scriptCollaboration>

async function readBoard(page: Page, teamId: string, epochId: string): Promise<EpochBoard> {
  const result = await page.evaluate(input => (globalThis as unknown as { halo: HaloAPI }).halo.teamEpochBoard(input), { teamId, epochId })
  expect(result.success).toBe(true)
  return result.data as EpochBoard
}

async function readDetail(page: Page, teamId: string): Promise<TeamDetail> {
  return page.evaluate(async id => {
    const result = await (globalThis as unknown as { halo: HaloAPI }).halo.teamGetDetail(id)
    if (!result.success || !result.data) throw new Error(`Could not read the retained team: ${result.error}`)
    return result.data as TeamDetail
  }, teamId)
}

async function readTasks(page: Page, teamId: string): Promise<TeamConversation[]> {
  return page.evaluate(async id => {
    const result = await (globalThis as unknown as { halo: HaloAPI }).halo.teamListConversations(id)
    if (!result.success) throw new Error(`Could not read the retained task: ${result.error}`)
    return result.data as TeamConversation[]
  }, teamId)
}

async function taskHistory(page: Page, task: { teamId: string; epochId: string; spaceId: string }, member: { appId: string }): Promise<StoredMessage[]> {
  const result = await page.evaluate(input => (globalThis as unknown as { halo: HaloAPI }).halo.teamChatMessages(input), {
    teamId: task.teamId, epochId: task.epochId, appId: member.appId, spaceId: task.spaceId,
  })
  expect(result.success, 'Read the real member transcript without replacing its storage').toBe(true)
  return (result.data as StoredMessage[]).map(({ id, role, content }) => ({ id, role, content }))
}

const memberHistory = (page: Page, collab: Collaboration, member: TeamMember) => taskHistory(page, { teamId: collab.detail.team.id, epochId: collab.task.epochId, spaceId: collab.spaceId }, member)

async function expectSourceTeam(page: Page) {
  await expect(page.getByText('Temporary team', { exact: true })).toBeVisible()
  await expect(page.getByRole('group', { name: 'Team members', exact: true })).toBeVisible()
}

async function prepareCollaboration(page: Page, script: CollaborationScript): Promise<Collaboration> {
  await navigateToChat(page)
  const turn = await sendAcceptanceMessage(page, startMessage)
  await expect(page.locator('.message-assistant [data-message-content]').filter({ hasText: readyMessage })).toContainText(readyMessage, { timeout: 60000 })
  await waitForAcceptanceIdle(page, turn.conversationId)
  const source = await readAcceptanceConversation(page, turn.spaceId, turn.conversationId)
  const summary = await page.evaluate(async id => {
    const result = await (globalThis as unknown as { halo: HaloAPI }).halo.teamCollabForConversation(id)
    if (!result.success || !result.data) throw new Error('The UI-created collaboration must have a persisted source association')
    return result.data as { teamId: string; epochId: string }
  }, turn.conversationId)
  const detail = await readDetail(page, summary.teamId)
  expect(detail.team).toMatchObject({ ephemeral: true, coordinatorConversationId: source.id })
  expect(script.errors).toEqual([])
  expect([...script.created.keys()].sort()).toEqual([...memberNames].sort())
  const members = (await readBoard(page, detail.team.id, summary.epochId)).members.filter(member => !member.isSystemCoordinator)
  expect(members.map(member => member.appId).sort()).toEqual([...script.created.values()].map(receipt => receipt.handle).sort())
  expect([...script.created.values()].map(receipt => receipt.name).sort()).toEqual([...memberNames].sort())
  expect(members.map(member => member.memberName).sort()).toEqual([...memberNames].sort())
  const roles = new Map([...script.created].map(([role, receipt]) => [receipt.handle, role]))
  const tasks = await readTasks(page, detail.team.id)
  expect(tasks).toHaveLength(1)
  expect(tasks[0]).toMatchObject({ epochId: summary.epochId, kind: 'collab', readonly: false })
  const directory = await page.evaluate(() => (globalThis as unknown as { halo: HaloAPI }).halo.teamList())
  expect(directory.success).toBe(true)
  expect((directory.data as Array<{ id: string }>).some(team => team.id === detail.team.id)).toBe(false)
  await expectSourceTeam(page)
  return { detail, members, roles, task: tasks[0], source, spaceId: turn.spaceId }
}

interface SavedTeam { teamId: string; detail: TeamDetail }

async function keepCollaboration(page: Page, collab: Collaboration): Promise<SavedTeam> {
  await page.getByRole('group', { name: 'Team members', exact: true }).getByRole('button', { name: /View team progress$/ }).click()
  const keep = page.getByRole('button', { name: 'Keep this team', exact: true })
  await keep.click()
  await expect(page.getByRole('button', { name: 'Open saved team', exact: true })).toBeVisible()
  await expect(keep).toHaveCount(0)
  const original = await readDetail(page, collab.detail.team.id)
  expect(original.team.savedTeamId, 'Keeping must link the saved team to its collaboration').toBeTruthy()
  return { teamId: original.team.savedTeamId!, detail: await readDetail(page, original.team.savedTeamId!) }
}

async function expectOriginalIntact(page: Page, collab: Collaboration, saved: SavedTeam) {
  const current = await readDetail(page, collab.detail.team.id)
  expect(current.team).toMatchObject({ id: collab.detail.team.id, ephemeral: true, coordinatorConversationId: collab.source.id, leadAppId: collab.detail.team.leadAppId, savedTeamId: saved.teamId })
  expect(current.members.map(member => member.appId).sort()).toEqual(collab.detail.members.map(member => member.appId).sort())
  expect((await readBoard(page, collab.detail.team.id, collab.task.epochId)).members.map(member => member.appId).sort()).toEqual(collab.members.map(member => member.appId).sort())
  const tasks = await readTasks(page, collab.detail.team.id)
  expect(tasks).toHaveLength(1)
  expect(tasks[0]).toMatchObject({ epochId: collab.task.epochId, kind: 'collab', readonly: false })
  const association = await page.evaluate(id => (globalThis as unknown as { halo: HaloAPI }).halo.teamCollabForConversation(id), collab.source.id)
  expect(association).toMatchObject({ success: true, data: { teamId: collab.detail.team.id, epochId: collab.task.epochId, saved: true, savedTeamId: saved.teamId } })
}

/** Saving copies configuration into new identities, never the temporary actors' work. */
async function expectSavedTeam(page: Page, collab: Collaboration, saved: SavedTeam) {
  const current = await readDetail(page, saved.teamId)
  expect(current.team).toMatchObject({ id: saved.teamId, ephemeral: false })
  expect(current.team.id).not.toBe(collab.detail.team.id)
  expect(current.team.leadAppId).not.toBe(collab.detail.team.leadAppId)
  const directory = await page.evaluate(() => (globalThis as unknown as { halo: HaloAPI }).halo.teamList())
  expect(directory.success).toBe(true)
  expect((directory.data as Array<{ id: string }>).some(team => team.id === collab.detail.team.id)).toBe(false)
  expect((directory.data as Array<{ id: string }>).some(team => team.id === saved.teamId)).toBe(true)
  const roster = current.members.map(member => member.appId)
  for (const member of collab.members) {
    expect(roster, 'A saved digital human must not take over a temporary identity').not.toContain(member.appId)
    const savedMember = current.members.find(candidate => candidate.memberName === member.memberName)
    expect(savedMember).toBeTruthy()
    const identities = await page.evaluate(async ({ temporary, permanent }) => {
      const api = (globalThis as unknown as { halo: HaloAPI }).halo
      return { temporary: await api.appGet(temporary), permanent: await api.appGet(permanent) }
    }, { temporary: member.appId, permanent: savedMember!.appId })
    expect(identities.temporary.data ?? null, 'Saving must not install the source temporary identity').toBeNull()
    expect(identities.permanent).toMatchObject({ success: true, data: { id: savedMember!.appId } })
  }
  expect(roster, 'The collaboration coordinator never joins the saved team').not.toContain(collab.detail.team.leadAppId)
  expect(await readTasks(page, saved.teamId)).toEqual([])
}

/** The conversation list shrinks to an icon rail while the canvas is open, so the canvas is collapsed first. */
async function openOriginalConversation(page: Page, collab: Collaboration) {
  await navigateToChat(page)
  const collapse = page.getByRole('button', { name: 'Collapse canvas', exact: true })
  if (await collapse.isVisible()) await collapse.click()
  await openManagedConversation(page, collab.source.title, collab.spaceId)
}

async function openOriginalTask(page: Page, collab: Collaboration) {
  await openOriginalConversation(page, collab)
  await expectSourceTeam(page)
}

async function openSavedTeam(page: Page, saved: SavedTeam) {
  await openTeamCard(page, saved.detail.team.name)
  await page.getByRole('button', { name: 'Start task', exact: true }).first().click()
}

async function sendInNewTask(page: Page, member: TeamMember, message: string, response: string) {
  const room = await selectTaskMember(page, member.appId, member.memberName)
  await room.locator('textarea').fill(message)
  await room.locator('textarea').press('Enter')
  const reply = room.locator('.message-assistant [data-message-content]').filter({ hasText: response })
  await expect(reply).toHaveCount(1, { timeout: 30000 })
  await expect(reply).toBeVisible()
}

test('keeping a collaboration saves its members as a separate team, leaves the collaboration as it was, and every member of the saved team can chat on a new task after restart', acceptance('teams.collaboration.keep-existing'), async ({ model, acceptanceApp, window }, testInfo) => {
  test.setTimeout(240000)
  const script = scriptCollaboration(model)
  const collab = await prepareCollaboration(window, script)
  const saved = await keepCollaboration(window, collab)
  await expectOriginalIntact(window, collab, saved)
  await expectSavedTeam(window, collab, saved)
  const reopened = await acceptanceApp.restart()
  await expectOriginalIntact(reopened, collab, saved)
  await expectSavedTeam(reopened, collab, saved)
  await openSavedTeam(reopened, saved)
  const roster = (await readDetail(reopened, saved.teamId)).members
  const participants = roster.filter(member => member.appId === saved.detail.team.leadAppId || collab.members.some(candidate => candidate.memberName === member.memberName))
  expect(participants.length).toBe(collab.members.length + 1)
  for (const member of participants) {
    await sendInNewTask(reopened, member, `Confirm you are reachable after restart, ${member.memberName}.`, `${member.memberName} is reachable in the retained task.`)
  }
  const tasks = await readTasks(reopened, saved.teamId)
  expect(tasks).toHaveLength(1)
  for (const member of participants) {
    const history = await taskHistory(reopened, { teamId: saved.teamId, epochId: tasks[0].epochId, spaceId: collab.spaceId }, member)
    expect(history.filter(item => item.role === 'user').map(item => item.content)).toEqual([`Confirm you are reachable after restart, ${member.memberName}.`])
  }
  await expectOriginalIntact(reopened, collab, saved)
  for (const member of collab.members) expect(JSON.stringify(await memberHistory(reopened, collab, member))).not.toContain('reachable after restart')
  expect(script.errors).toEqual([])
  await testInfo.attach('saved-team', { body: JSON.stringify({ saved: await readDetail(reopened, saved.teamId), tasks, original: await readDetail(reopened, collab.detail.team.id) }, null, 2), contentType: 'application/json' })
})

test('after restart each temporary member’s work is read-only in the original conversation and absent from the saved team', acceptance('teams.collaboration.keep-history'), async ({ model, acceptanceApp, window }, testInfo) => {
  test.setTimeout(240000)
  const script = scriptCollaboration(model)
  const collab = await prepareCollaboration(window, script)
  const rail = window.getByRole('group', { name: 'Team members', exact: true })
  const room = window.getByRole('region', { name: 'Conversation', exact: true })
  await expect(rail.locator('[aria-pressed="true"]')).toHaveCount(0)
  for (const member of collab.members) {
    const button = rail.locator(`[data-app-id="${member.appId}"]`)
    await expect(button).toBeVisible()
    await expect(button).toContainText(member.memberName)
    await button.click()
    await expect(button).toHaveAttribute('aria-pressed', 'true')
    await expect(rail.locator('[aria-pressed="true"]')).toHaveCount(1)
    const role = collab.roles.get(member.appId)!
    await expect(room.getByText(reviews[role].reply, { exact: true })).toBeVisible()
    await expect(room).not.toContainText(reviews[role === 'Analyst' ? 'Reviewer' : 'Analyst'].reply)
  }
  await room.getByRole('button', { name: 'Back to main chat', exact: true }).click()
  await expect(window.locator('.message-assistant [data-message-content]').filter({ hasText: readyMessage })).toBeVisible()
  await expectSourceTeam(window)
  await expect(rail.locator('[aria-pressed="true"]')).toHaveCount(0)
  const before = new Map<string, StoredMessage[]>()
  for (const member of collab.members) {
    const role = collab.roles.get(member.appId)!
    const { assignment, reply } = reviews[role]
    const other = reviews[role === 'Analyst' ? 'Reviewer' : 'Analyst']
    const history = await memberHistory(window, collab, member)
    expect(history.some(message => message.content.includes(assignment))).toBe(true)
    expect(history.filter(message => message.role === 'assistant' && message.content === reply)).toHaveLength(1)
    for (const message of history) {
      expect(message.content).not.toContain(other.assignment)
      expect(message.content).not.toContain(other.reply)
    }
    before.set(member.appId, history)
  }
  const saved = await keepCollaboration(window, collab)
  const reopened = await acceptanceApp.restart()
  await openOriginalTask(reopened, collab)
  await expectOriginalIntact(reopened, collab, saved)
  for (const member of collab.members) {
    expect(await memberHistory(reopened, collab, member)).toEqual(before.get(member.appId))
    const room = await selectTaskMember(reopened, member.appId, member.memberName)
    const role = collab.roles.get(member.appId)!
    const { assignment, reply } = reviews[role]
    const other = reviews[role === 'Analyst' ? 'Reviewer' : 'Analyst']
    await expect(room.getByText(reply, { exact: true })).toBeVisible()
    await room.getByRole('button', { name: 'Received a message from Main chat', exact: true }).click()
    await expect(room.getByText(assignment, { exact: false })).toBeVisible()
    await expect(room).not.toContainText(other.assignment)
    await expect(room).not.toContainText(other.reply)
    await expect(room.getByRole('status').filter({ hasText: 'Temporary team members can’t be messaged directly' })).toBeVisible()
    await expect(room.getByRole('textbox')).toHaveCount(0)
    await room.getByRole('button', { name: 'Back to main chat', exact: true }).press('Enter')
    await expect(reopened.locator('.message-assistant [data-message-content]').filter({ hasText: readyMessage })).toBeVisible()
  }
  await expectOriginalIntact(reopened, collab, saved)
  await expectSavedTeam(reopened, collab, saved)
  expect((await readAcceptanceConversation(reopened, collab.spaceId, collab.source.id)).messages).toEqual(collab.source.messages)
  expect(script.errors).toEqual([])
  await testInfo.attach('retained-member-histories', { body: JSON.stringify(Object.fromEntries(before), null, 2), contentType: 'application/json' })
})
