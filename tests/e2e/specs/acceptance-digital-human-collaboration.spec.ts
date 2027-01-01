import type { Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import { getAppChatConversationId } from '../../../src/shared/apps/im-keys'
import { test, expect, acceptance } from '../fixtures/acceptance-automation'
import { collaboratorReceipt, hasRetiredDailyTeamTool, type CollaboratorReceipt } from '../fixtures/acceptance-collaboration'
import { createModelGate, modelTool, type ModelRequest } from '../fixtures/acceptance-model'

test.setTimeout(180000)

test('a due reminder can delegate after an unrelated stop', acceptance('automation.reminders.delegate-after-stop'), async ({ model, automation, window }) => {
  const { appId } = automation
  const conversationId = getAppChatConversationId(appId)
  const target = { appId, spaceId: 'halo-temp', conversationId }
  const start = 'Set a reminder to check the report later.'
  const stop = 'Start a separate review now.'
  const due = 'Delegate the due report check.'
  const assignment = 'Verify the scheduled report token.'
  const gate = createModelGate()
  let started = 0
  let assigned = 0
  let received = 0
  let scheduled = false
  model.respond(request => {
    if (request.text.includes(start)) {
      if (request.lastUserText.includes(due) || request.toolResults.some(result => result.id === 'delegate-check')) {
        if (request.toolResults.some(result => result.id === 'delegate-check')) return { text: 'Assignment handled.' }
        assigned++
        return { tools: [modelTool(request, 'spawn_agent', { name: 'Verifier', prompt: assignment }, 'delegate-check')] }
      }
      if (request.lastUserText.includes(stop)) {
        started++
        return { text: 'Unrelated review in progress.', hold: gate.promise }
      }
      const reminder = request.toolResults.find(result => result.id === 'set-check')
      if (!reminder) return { tools: [modelTool(request, 'set_reminder', { message: due, after_minutes: 0.3 }, 'set-check')] }
      scheduled = reminder.text.includes('Reminder set')
      return { text: 'Reminder recorded.' }
    }
    if (request.text.includes(assignment)) received++
    return { text: 'Verification complete.' }
  })
  const send = (message: string) => window.evaluate(input => (globalThis as unknown as { halo: HaloAPI }).halo.appChatSend(input), { ...target, message })
  const idle = () => window.evaluate(async ({ appId, conversationId }) =>
    (await (globalThis as unknown as { halo: HaloAPI }).halo.appChatStatus(appId, conversationId)).data?.isGenerating === false, target)
  try {
    expect((await send(start)).success).toBe(true)
    await expect.poll(() => scheduled, { timeout: 20000 }).toBe(true)
    await expect.poll(idle).toBe(true)
    expect((await send(stop)).success).toBe(true)
    await expect.poll(() => started).toBe(1)
    expect((await window.evaluate(({ appId, conversationId }) => (globalThis as unknown as { halo: HaloAPI }).halo.appChatStop(appId, conversationId), target)).success).toBe(true)
    await expect.poll(idle).toBe(true)
    expect(assigned).toBe(0)
    gate.release()
    await expect.poll(() => received, { timeout: 60000 }).toBe(1)
    expect((await api(window).collabFor(conversationId)).data).toMatchObject({ members: [{ memberName: 'Verifier' }] })
    expect((await api(window).messages(target)).data?.filter(row => row.source === 'reminder')).toHaveLength(1)
    expect({ started, assigned }).toEqual({ started: 1, assigned: 1 })
  } finally { gate.release() }
})

const startMessage = 'Organize a temporary team: one checker verifies item alpha and reports back to me here.'
const dispatch = 'Check item alpha and wait for my follow-up before reporting.'
const followUp = 'Send the verified alpha result to lead.'
const memberResult = 'alpha-checked-417'
const coordinatorReply = `The checker reported ${memberResult}.`

function scriptCollaboration() {
  let created: CollaboratorReceipt | undefined
  const errors: string[] = []
  const reply = (request: ModelRequest) => {
    if (hasRetiredDailyTeamTool(request)) errors.push('A retired daily team tool was advertised.')
    if (request.text.includes(startMessage)) {
      const receipt = request.toolResults.find(result => result.id === 'dh-collaborator')
      if (!receipt) return { tools: [modelTool(request, 'spawn_agent', { name: 'Checker', prompt: dispatch }, 'dh-collaborator')] }
      try { created = collaboratorReceipt(receipt) }
      catch (error) { errors.push(String(error)); return { text: 'The collaborator could not be created.' } }
      const duplicate = request.toolResults.find(result => result.id === 'dh-collab-duplicate')
      if (!duplicate) return { tools: [modelTool(request, 'spawn_agent', { name: ' Checker ', prompt: 'Do not create a second checker.' }, 'dh-collab-duplicate')] }
      if (!duplicate.text.includes('already uses the address')) { errors.push('A duplicate checker was not refused.'); return { text: 'Could not verify duplicate name handling.' } }
      const sent = request.toolResults.find(result => result.id === 'dh-collab-send')
      if (!sent) return { tools: [modelTool(request, 'team_send', { to: created.handle, message: followUp }, 'dh-collab-send')] }
      if (sent.error) { errors.push(`Dispatch failed: ${sent.text}`); return { text: 'The collaborator could not receive the follow-up.' } }
      return { text: request.text.includes(coordinatorReply) ? 'There are no additional findings.' : request.text.includes(memberResult) ? coordinatorReply : 'The checker is working on item alpha.' }
    }
    if (request.text.includes(dispatch)) {
      // Reporting before the follow-up races the new instruction, which cancels stale calls.
      if (!request.text.includes(followUp)) return { text: 'The alpha check is ready.' }
      const reported = request.toolResults.find(result => result.id === 'dh-member-report')
      if (!reported) return { tools: [modelTool(request, 'team_send', { to: 'lead', message: memberResult }, 'dh-member-report')] }
      if (reported.error) errors.push(`Member report failed: ${reported.text}`)
      return { text: 'The alpha check was reported to lead.' }
    }
    errors.push(`Unexpected model request ${request.sequence}`)
    return { text: 'No matching fixture work.' }
  }
  return { reply, errors, get created() { return created } }
}

const api = (page: Page) => ({
  collabFor: (conversationId: string) => page.evaluate(
    id => (globalThis as unknown as { halo: HaloAPI }).halo.teamCollabForConversation(id), conversationId),
  messages: (input: { appId: string; spaceId: string; conversationId: string }) => page.evaluate(
    value => (globalThis as unknown as { halo: HaloAPI }).halo.appChatMessages(value), input),
})

test('a digital human\u2019s own chat organizes a temporary team and receives its member\u2019s report there', acceptance('teams.collaboration.digital-human-chat'), async ({ model, automation, window }) => {
  const script = scriptCollaboration()
  model.respond(script.reply)
  const person = await window.evaluate(id => (globalThis as unknown as { halo: HaloAPI }).halo.appGet(id), automation.appId)
  expect(person.success).toBe(true)
  const spaceId = (person.data as { spaceId: string }).spaceId

  const created = await window.evaluate(appId => (globalThis as unknown as { halo: HaloAPI }).halo.appSessionCreate({ appId }), automation.appId)
  expect(created.success).toBe(true)
  const chat = created.data!.conversationId

  const sent = await window.evaluate(input => (globalThis as unknown as { halo: HaloAPI }).halo.appChatSend(input), {
    appId: automation.appId, spaceId, conversationId: chat, message: startMessage,
  })
  expect(sent.success, 'The owner\u2019s message reaches the digital human').toBe(true)

  await expect.poll(async () => (await api(window).collabFor(chat)).data ?? null, { timeout: 60000 })
    .toMatchObject({ active: true })
  const collab = (await api(window).collabFor(chat)).data as { teamId: string }

  // Conversation collaboration is off by default for a digital human; the report still arrives.
  await expect.poll(async () => {
    const history = await api(window).messages({ appId: automation.appId, spaceId, conversationId: chat })
    const rows = (history.data ?? []) as Array<{ role: string; content: string; source?: string; metadata?: Record<string, unknown> }>
    return {
      report: rows.some(row => row.source === 'team-message' && row.content.includes(memberResult) && row.metadata?.fromMemberName === script.created?.name),
      answered: rows.some(row => row.role === 'assistant' && row.content.includes(coordinatorReply)),
    }
  }, { timeout: 90000 }).toEqual({ report: true, answered: true })

  expect(script.created?.handle).toBeTruthy()
  expect(script.created?.name).toBe('Checker')
  expect((await api(window).collabFor(chat)).data).toMatchObject({ members: [{ appId: script.created?.handle, memberName: 'Checker' }] })
  expect(script.errors).toEqual([])
  const defaultChat = getAppChatConversationId(automation.appId)
  expect((await api(window).collabFor(defaultChat)).data ?? null, 'Another chat of the same digital human has no collaboration').toBeNull()

  const deleted = await window.evaluate(input => (globalThis as unknown as { halo: HaloAPI }).halo.appSessionDelete(input), {
    appId: automation.appId, spaceId, conversationId: chat,
  })
  expect(deleted.success).toBe(true)
  // A dissolved team reads back as a successful lookup with no data.
  await expect.poll(async () => {
    const detail = await window.evaluate(id => (globalThis as unknown as { halo: HaloAPI }).halo.teamGetDetail(id), collab.teamId)
    return { success: detail.success, team: detail.data ?? null, association: (await api(window).collabFor(chat)).data ?? null }
  }, {
    timeout: 30000, message: 'Deleting the chat dissolves the temporary collaboration it started',
  }).toEqual({ success: true, team: null, association: null })
})
