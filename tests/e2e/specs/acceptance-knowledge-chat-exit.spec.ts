import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { HaloAPI } from '../../../src/preload'
import { createKnowledgeBase, expect, knowledgeAcceptance, test } from '../fixtures/acceptance-knowledge'
import { readManagedConversation, seedManagedConversation } from '../fixtures/acceptance-management'
import { createModelGate } from '../fixtures/acceptance-model'

test('leaving knowledge details cancels only its temporary chat', knowledgeAcceptance('knowledge.use.chat-exit', 'scripted'), async ({ acceptanceApp, window, model }, info) => {
  test.setTimeout(90000)
  const space = 'halo-temp'
  const kb = await createKnowledgeBase(window, 'Temporary research')
  const other = await seedManagedConversation(window, space, 'Keep this chat', [{ role: 'user', content: 'Keep this note.' }])
  const question = 'Which documents mention the cedar cabinet?'
  const gate = createModelGate()
  model.respond(request => request.lastUserText.includes(question)
    ? { text: 'Checking the cabinet references.', hold: gate.promise }
    : { text: 'Unrelated request.' })
  const questions = () => model.exchanges.filter(item => item.request.lastUserText.includes(question))
  const snapshot = (id: string) => window.evaluate(async ({ id, space }) => {
    const api = (globalThis as unknown as { halo: HaloAPI }).halo
    const state = await api.getSessionState(id)
    const record = await api.getConversation(space, id)
    if (!state.success) throw new Error('Unable to verify session activity')
    return { active: (state.data as { isActive: boolean }).isActive, exists: record.success, error: record.error }
  }, { id, space })

  try {
    await window.getByTitle('Ask this knowledge base', { exact: true }).click()
    await window.getByPlaceholder('Ask a question…', { exact: true }).fill(question)
    await window.getByTitle('Send', { exact: true }).click()
    await expect.poll(() => questions().length).toBe(1)
    await expect.poll(() => window.evaluate(() => (globalThis as unknown as { acceptanceProbe: { turns: unknown[] } }).acceptanceProbe.turns.length)).toBeGreaterThan(0)
    const id = await window.evaluate(async ({ space, question }) => {
      const state = globalThis as unknown as { halo: HaloAPI; acceptanceProbe: { turns: Array<{ conversationId: string; spaceId: string }> } }
      for (const turn of state.acceptanceProbe.turns.filter(turn => turn.spaceId === space)) {
        const result = await state.halo.getConversation(space, turn.conversationId)
        const chat = result.data as { ephemeral?: boolean; messages: Array<{ role: string; content: string }> } | undefined
        if (chat?.ephemeral && chat.messages.some(message => message.role === 'user' && message.content.includes(question))) return turn.conversationId
      }
      throw new Error('No temporary chat owns the submitted question')
    }, { space, question })
    expect(id).not.toBe(other.id)
    const file = join(acceptanceApp.profile, '.halo/temp/conversations', `${id}.json`)
    expect(existsSync(file)).toBe(true)
    await window.getByRole('button', { name: 'Files', exact: true }).click()
    await expect(window.getByPlaceholder('Ask a question…')).toHaveCount(0)
    await window.getByTitle('Ask this knowledge base', { exact: true }).click()
    await expect(window.getByText(question, { exact: true })).toBeVisible()
    expect(await snapshot(id)).toMatchObject({ active: true, exists: true })
    expect(questions()[0]).toMatchObject({ cancelled: false, completed: false })

    await window.getByRole('button', { name: 'Knowledge Bases', exact: true }).click()
    await expect(window.getByRole('heading', { level: 2, name: kb.name, exact: true })).toHaveCount(0)
    await expect(window.getByRole('button', { name: 'New knowledge base', exact: true })).toBeVisible()
    await expect.poll(() => questions()[0].cancelled, { timeout: 30000 }).toBe(true)
    await expect.poll(() => snapshot(id), { timeout: 30000 }).toMatchObject({ active: false, exists: false, error: 'Conversation not found' })
    expect(existsSync(file)).toBe(false)
    expect(questions()).toHaveLength(1)
    expect(questions()[0].completed).toBe(false)
    expect((await readManagedConversation(window, space, other.id)).messages).toEqual(other.messages)
    await info.attach('knowledge-chat-exit', { contentType: 'application/json', body: JSON.stringify({ preservedAcrossTabs: true, cancelled: true, temporaryRecordRemoved: true, ordinaryChatPreserved: true }) })
  } finally { gate.release() }
})
