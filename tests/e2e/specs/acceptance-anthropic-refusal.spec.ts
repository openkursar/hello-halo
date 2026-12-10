import { randomUUID } from 'node:crypto'
import {
  test, expect, acceptance, readAcceptanceConversation, readAcceptanceErrors,
  sendAcceptanceMessage, waitForAcceptanceIdle,
} from '../fixtures/acceptance-app'
import { navigateToChat } from '../fixtures/helpers'

const MODEL = 'claude-sonnet-4-5-20250929'
// Longer than the SDK's first retry backoff: guards that this deterministic failure is never retried.
const RETRY_WINDOW_MS = 8000

test.use({
  sdkEngine: 'halo',
  aiSource: async ({ model }, use) => {
    await use({ provider: 'anthropic', model: MODEL, apiUrl: model.url, apiKey: 'local-scripted-endpoint' })
  },
})
test.setTimeout(150000)

test('an Anthropic refusal shows its explanation once, without a retried request', acceptance('chat.provider-replies.anthropic-refusal'), async ({ model, window }, info) => {
  const explanation = `This request could enable cyber harm ${randomUUID()}. Benign security work can also trigger this category.`
  const question = `Anthropic refusal question ${randomUUID()}`
  const followUp = `Anthropic follow-up ${randomUUID()}`
  const answer = `Anthropic answer ${randomUUID()}`
  model.respond(request => {
    if (request.lastUserText.includes(followUp)) return { text: answer }
    if (request.lastUserText.includes(question)) return { refusal: { category: 'cyber', explanation } }
    throw new Error(`Unexpected Anthropic request ${request.sequence}: ${request.lastUserText.slice(0, 200)}`)
  })

  await navigateToChat(window)
  const sentAt = Date.now()
  const failed = await sendAcceptanceMessage(window, question)
  await expect(window.getByText(explanation, { exact: false }).first()).toBeVisible({ timeout: 20000 })
  const shownAfterMs = Date.now() - sentAt

  const errors = await readAcceptanceErrors(window)
  expect(errors.length).toBeGreaterThan(0)
  for (const error of errors) {
    expect(error).toMatchObject({ type: 'error', conversationId: failed.conversationId, error: expect.stringContaining(explanation) })
  }
  await waitForAcceptanceIdle(window, failed.conversationId, { expectedErrors: errors })

  await window.waitForTimeout(RETRY_WINDOW_MS)
  expect(model.exchanges.filter(exchange => exchange.request.lastUserText.includes(question))).toHaveLength(1)

  const stored = await readAcceptanceConversation(window, failed.spaceId, failed.conversationId)
  expect(stored.messages.filter(message => message.role === 'user').map(message => message.content)).toEqual([question])
  expect(stored.messages.some(message => message.error?.includes(explanation))).toBe(true)
  expect(stored.messages.some(message => message.role === 'assistant' && message.content.trim() && !message.error)).toBe(false)

  const next = await sendAcceptanceMessage(window, followUp)
  expect(next.conversationId).toBe(failed.conversationId)
  await expect(window.locator('.message-assistant').last()).toContainText(answer)
  await waitForAcceptanceIdle(window, next.conversationId, { expectedErrors: errors })
  const after = await readAcceptanceConversation(window, next.spaceId, next.conversationId)
  expect(after.messages.filter(message => message.role === 'assistant' && message.content === answer && !message.error)).toHaveLength(1)

  await info.attach('anthropic-refusal', {
    body: JSON.stringify({ shownAfterMs, requests: model.exchanges.map(({ request, reply }) => ({ sequence: request.sequence, lastUserText: request.lastUserText.slice(0, 200), reply })) }, null, 2),
    contentType: 'application/json',
  })
})
