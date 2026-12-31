import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Page } from '@playwright/test'
import { acceptance } from '../fixtures/acceptance-app'
import { expectUsageTotal, replyUsageDetails } from '../fixtures/acceptance-reply-usage'
import { test, expect, OWNER_ID, imTranscript, showImConversation, waitForImIdle, type GuestApp } from '../fixtures/acceptance-guest'
import { modelTool, type ModelRequest } from '../fixtures/acceptance-model'

const turns = [
  { question: 'Give me the first IM usage fixture answer.', answer: 'First IM usage fixture answer.', tokens: 120, calls: 1 },
  { question: 'Read the IM usage evidence and give me the second answer.', answer: 'Second IM usage fixture answer.', tokens: 240, calls: 2 },
]

test.use({ aiSource: async ({ model }, use) => {
  await use({ provider: 'anthropic', apiType: 'anthropic_passthrough', apiUrl: model.url, apiKey: 'local-scripted-endpoint', model: 'claude-sonnet-4-5' })
} })
test.setTimeout(120000)

async function inspectOwnerHistory(page: Page, app: GuestApp, expected?: { conversationId: string; ids: string[] }) {
  const { conversationId, messages } = await imTranscript(page, app, OWNER_ID)
  const replies = messages.filter(message => message.role === 'assistant' && !message.error)
  expect(messages.filter(message => message.role === 'user').map(message => message.content)).toEqual(turns.map(turn => turn.question))
  expect(replies.map(message => message.content)).toEqual(turns.map(turn => turn.answer))
  const ids = replies.map(reply => reply.id)
  expect(ids.every(Boolean)).toBe(true)
  expect(new Set(ids).size).toBe(turns.length)
  if (expected) expect({ conversationId, ids }).toEqual(expected)

  await showImConversation(page, app, OWNER_ID, turns[0].answer)
  for (const [index, turn] of turns.entries()) {
    const row = page.locator(`[data-message-id=${JSON.stringify(ids[index])}]`)
    await expect(row).toHaveCount(1)
    await expect(row).toContainText(turn.answer)
    const usage = row.getByRole('button', { name: 'Usage for this reply', exact: true })
    await usage.press('Enter')
    const details = replyUsageDetails(page)
    await expectUsageTotal(details, turn.tokens)
    await expect(details.getByText(turn.calls === 1 ? '1 model call' : `${turn.calls} model calls`, { exact: true })).toBeVisible()
    await usage.press('Escape')
    await expect(details).toHaveCount(0)
  }
  const replyIds = replies.map(reply => {
    const id = reply.metadata?.usageReplyId
    if (!id) throw new Error('Persisted reply has no usage identity')
    return id
  })
  return { conversationId, ids, replyIds }
}

function checkImDeliveries(profile: string, replyIds: string[]) {
  const db = new DatabaseSync(join(profile, '.halo', 'usage.db'), { readOnly: true })
  try {
    const links = replyIds.map(id => db.prepare(`SELECT activity_id AS activity, segment_id AS segment
      FROM fact WHERE kind = 'activity_linked' AND json_extract(payload, '$.messageId') = ?`).all(id) as { activity: string; segment: string }[])
    for (const link of links) expect(link).toEqual([{ activity: expect.any(String), segment: expect.any(String) }])
    expect(new Set(links.map(([link]) => link.activity)).size).toBe(turns.length)
    expect(new Set(links.map(([link]) => link.segment)).size).toBe(turns.length)
    const deliveries = db.prepare(`SELECT activity_id AS activity, segment_id AS segment, json_extract(payload, '$.state') AS state,
      json_extract(payload, '$.deliveryId') AS id FROM fact WHERE kind = 'delivery' AND json_extract(payload, '$.channelType') = 'im' ORDER BY seq`).all() as { id: string }[]
    expect(deliveries).toEqual(links.flatMap(([link]) => ['requested', 'accepted'].map(state => ({ ...link, state, id: expect.any(String) }))))
    for (let i = 0; i < deliveries.length; i += 2) expect(deliveries[i].id).toBe(deliveries[i + 1].id)
  } finally { db.close() }
}

test('the owner’s original IM history keeps separate reply usage after restart', acceptance('chat.usage.reply-attribution', { surface: 'im-history' }), async ({ acceptanceApp, guestApp, model, wecom, window }) => {
  const fixture = join(guestApp.workDir, 'usage-im-evidence.txt')
  const marker = 'The isolated owner IM evidence was read.'
  const toolId = 'usage-im-read-evidence'
  writeFileSync(fixture, `${marker}\n`)
  const calls: { turn: number; protocol: ModelRequest['protocol']; result?: boolean }[] = []
  model.respond(request => {
    const result = request.toolResults.find(entry => entry.id === toolId)
    if (result) {
      calls.push({ turn: 1, protocol: request.protocol, result: !result.error && result.text.includes(marker) })
      return { text: turns[1].answer }
    }
    const turn = turns.findIndex(item => request.lastUserText.includes(item.question))
    calls.push({ turn, protocol: request.protocol })
    if (turn === 0) return { text: turns[0].answer }
    if (turn === 1) return { tools: [modelTool(request, 'Read', { file_path: fixture }, toolId)] }
    return { text: 'No IM usage fixture question was supplied.' }
  })

  for (const turn of turns) {
    const sent = await wecom.sendText({ senderId: OWNER_ID, senderName: 'Acceptance owner', chatId: OWNER_ID, chatType: 'direct', text: turn.question })
    await wecom.waitForReply({ requestId: sent.requestId, chatId: OWNER_ID, contains: turn.answer })
    await waitForImIdle(window, guestApp, OWNER_ID)
  }
  expect(calls).toEqual([
    { turn: 0, protocol: 'anthropic' },
    { turn: 1, protocol: 'anthropic' },
    { turn: 1, protocol: 'anthropic', result: true },
  ])
  const ids = await inspectOwnerHistory(window, guestApp)
  const reopened = await acceptanceApp.restart(profile => checkImDeliveries(profile, ids.replyIds))
  await inspectOwnerHistory(reopened, guestApp, { conversationId: ids.conversationId, ids: ids.ids })
  expect(model.exchanges).toHaveLength(3)
})
