import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Locator, Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import type { TokenUsage, TranscriptMessage } from '../../../src/shared/types/transcript'
import { acceptance, expect, readAcceptanceConversation, readAcceptanceErrors, sendAcceptanceMessage, test, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { openManagedConversation, openManagedPerson, openNewPersonConversation, seedManagedConversation, seedManagedPerson } from '../fixtures/acceptance-management'
import { createModelGate, modelTool } from '../fixtures/acceptance-model'
import { expectUsageTotal, usageFigure } from '../fixtures/acceptance-reply-usage'
import { navigateToChat } from '../fixtures/helpers'

test.use({ aiSource: async ({ model }, use) => {
  await use({ provider: 'anthropic', apiType: 'anthropic_passthrough', apiUrl: model.url, apiKey: 'local-scripted-endpoint', model: 'claude-sonnet-4-5' })
} })
test.setTimeout(120000)

function replyRow(page: Page, id: string) {
  return page.locator(`[data-message-id=${JSON.stringify(id)}]`)
}

async function inspectUsage(page: Page, id: string, inspect: (details: Locator) => Promise<void>) {
  const button = replyRow(page, id).getByRole('button', { name: 'Usage for this reply', exact: true })
  await button.press('Enter')
  await expect(button).toHaveAttribute('aria-describedby', /.+/)
  const tooltipId = await button.getAttribute('aria-describedby')
  const details = page.locator(`[role="tooltip"][id=${JSON.stringify(tooltipId)}]`)
  await expect(details).toBeVisible()
  await inspect(details)
  await button.press('Escape')
  await expect(details).toHaveCount(0)
}

test.describe('compatible gateway accounting', () => {
  test.use({ aiSource: async ({ model }, use) => {
    await use({ provider: 'openai', apiType: 'chat_completions', apiUrl: model.url, apiKey: 'local-scripted-endpoint', model: 'openai/gpt-fixture' })
  } })

  test('a saved reply reports the gateway’s input and cache increment without inventing a price', acceptance('chat.usage.values'), async ({ model, window }) => {
    const answer = 'The cache accounting fixture has finished.'
    model.respond(() => ({ text: answer, openAiUsage: { prompt_tokens: 5, cache_read_input_tokens: 100, completion_tokens: 2 } }))
    await navigateToChat(window)
    const turn = await sendAcceptanceMessage(window, 'Check this gateway usage receipt.')
    await expect(window.locator('.message-assistant').last()).toContainText(answer)
    await waitForAcceptanceIdle(window, turn.conversationId)
    expect(model.exchanges.map(exchange => [exchange.request.protocol, exchange.completed])).toEqual([['openai', true]])
    const saved = await readAcceptanceConversation(window, turn.spaceId, turn.conversationId)
    const reply = saved.messages.find(message => message.role === 'assistant' && message.content.includes(answer))
    expect(reply).toBeDefined()
    await inspectUsage(window, reply!.id, async details => {
      await expectUsageTotal(details, 107)
      for (const [label, value] of Object.entries({ 'Uncached input': '5', Output: '2', 'Cache read': '100', 'Cache write': '—' })) {
        await expect(usageFigure(details, label)).toHaveText(value)
      }
      await expect(details).not.toContainText('$')
    })
  })
})

for (const surface of ['space-chat', 'digital-human-chat'] as const) {
  test(`${surface} shows each turn’s own estimate before and after restart`, acceptance('chat.usage.reply-cost', { surface }), async ({ acceptanceApp, model, window }) => {
    // Sonnet 4.5 list price: $3 per million input tokens and $15 per million output tokens.
    const replies = [
      { question: 'Check the first estimate.', text: 'First estimate checked.', input: 20_000, cost: '$0.06' },
      { question: 'Check the higher estimate.', text: 'Higher estimate checked.', input: 50_000, cost: '$0.15' },
      { question: 'Check the lower estimate.', text: 'Lower estimate checked.', input: 10_000, cost: '$0.03' },
    ]
    model.respond(request => {
      const reply = replies.find(item => request.lastUserText.includes(item.question))
      return reply ? { text: reply.text, anthropicUsage: { input_tokens: reply.input, output_tokens: 20 } } : { text: 'Reply estimates' }
    })
    await navigateToChat(window)
    const person = surface === 'digital-human-chat' ? await seedManagedPerson(window, 'Estimate reviewer') : undefined
    if (person) await openNewPersonConversation(window, { id: person.id, name: person.spec.name })
    let target: { spaceId: string; conversationId: string } | undefined
    for (const reply of replies) {
      const turn = await sendAcceptanceMessage(window, reply.question, { expectedTarget: target })
      target ??= { spaceId: turn.spaceId, conversationId: turn.conversationId }
      expect(turn).toMatchObject(target)
      await expect(window.locator('.message-assistant').last()).toContainText(reply.text)
      await waitForAcceptanceIdle(window, turn.conversationId)
    }
    const inspect = async (page: Page) => {
      for (const reply of replies) {
        const row = page.locator('[data-message-id]').filter({ hasText: reply.text }).filter({ has: page.getByRole('button', { name: 'Usage for this reply' }) }).last()
        await expect(row).toBeVisible()
        await inspectUsage(page, (await row.getAttribute('data-message-id'))!, async details => {
          await expectUsageTotal(details, reply.input + 20)
          await expect(details.getByText('Estimated cost', { exact: true })).toBeVisible()
          await expect(details.getByText(reply.cost, { exact: true })).toBeVisible()
        })
      }
    }
    await inspect(window)
    const title = person ? undefined : (await readAcceptanceConversation(window, target!.spaceId, target!.conversationId)).title
    const page = await acceptanceApp.restart()
    if (person) {
      await openManagedPerson(page, person.spec.name)
      await page.getByTitle('Opens the conversation with this digital human in the workspace chat', { exact: true }).click()
    } else await openManagedConversation(page, title!, target!.spaceId)
    await inspect(page)
  })
}

for (const record of ['legacy-summary', 'no-record'] as const) {
  test(`an archived reply with ${record} does not invent detailed usage`, acceptance('chat.usage.reply-fallback', { record }), async ({ acceptanceApp, model, window }) => {
    const title = 'Archived usage history'
    const answer = 'An archived reply from before the detailed usage ledger.'
    const spaceId = 'halo-temp'
    const conversation = await seedManagedConversation(window, spaceId, title, [
      { role: 'user', content: 'Store this response for later.' }, { role: 'assistant', content: answer },
    ])
    const summary: TokenUsage | undefined = record === 'legacy-summary'
      ? { inputTokens: 70, outputTokens: 13, cacheReadTokens: 0, cacheCreationTokens: 0, totalCostUsd: 0, contextWindow: 1000 }
      : undefined
    if (summary) {
      const updated = await window.evaluate(({ spaceId, id, tokenUsage }) => (globalThis as unknown as { halo: HaloAPI }).halo.updateLastMessage(spaceId, id, { tokenUsage }), {
        spaceId, id: conversation.id, tokenUsage: summary,
      })
      expect(updated.success).toBe(true)
    }

    const page = await acceptanceApp.restart()
    const stored = await page.evaluate(async ({ spaceId, id }) => {
      const result = await (globalThis as unknown as { halo: HaloAPI }).halo.getConversation(spaceId, id)
      if (!result.success || !result.data) throw new Error('The archived conversation must remain readable')
      return (result.data as { messages: TranscriptMessage[] }).messages.find(message => message.role === 'assistant')
    }, { spaceId, id: conversation.id })
    expect(stored).toMatchObject({ content: answer })
    expect(stored?.tokenUsage).toEqual(summary)
    await openManagedConversation(page, title)
    const row = replyRow(page, stored!.id)
    await expect(row).toContainText(answer)
    await expect(row.getByRole('button', { name: 'Usage for this reply', exact: true })).toHaveText(summary ? 'Context 70' : 'Context —')
    await inspectUsage(page, stored!.id, async details => {
      await expect(details.getByText(summary ? 'Saved summary · not a turn total' : 'No usage record for this reply', { exact: true })).toBeVisible()
      await expect(details.getByRole('heading', { name: 'Usage this turn' })).toHaveCount(0)
      await expect(usageFigure(details, 'Total')).toHaveCount(0)
      await expect(details.getByText(/model call/)).toHaveCount(0)
      if (summary) {
        await expect(details.getByRole('heading')).toHaveText(['Context usage', 'Saved summary · not a turn total'])
        await expect(details.getByText('70 / 1.0K', { exact: true })).toBeVisible()
        await expect(details.getByText('7%', { exact: true })).toBeVisible()
        await expect(usageFigure(details, 'Input')).toHaveText('70')
        await expect(usageFigure(details, 'Output')).toHaveText('13')
        await expect(usageFigure(details, 'Cache read')).toHaveText('0')
        await expect(usageFigure(details, 'Cache write')).toHaveText('0')
      } else {
        await expect(details.locator('dd')).toHaveCount(0)
        await expect(details.getByRole('heading')).toHaveCount(0)
        await expect(details.getByText(/\d+%/)).toHaveCount(0)
      }
    })
    expect(model.exchanges).toHaveLength(0)
  })
}

test('a provider rejection after a real tool step shows only usage from the completed model call', acceptance('chat.usage.reply-fallback', { record: 'failed-reply' }), async ({ acceptanceApp, model, window }) => {
  const question = 'Read the fixture and finish this reply if the provider permits it.'
  const partial = 'I have started checking the evidence.'
  const rejection = 'Synthetic rejection after one reported model call'
  const fixture = join(acceptanceApp.profile, '.halo/temp/artifacts/failed-usage-evidence.txt')
  const marker = 'Only this known first call reached the tool.'
  const toolId = 'failed-usage-read'
  writeFileSync(fixture, marker)
  let sawResult = false
  model.respond(request => {
    const result = request.toolResults.find(result => result.id === toolId)
    if (result) {
      sawResult ||= !result.error && result.text.includes(marker)
      return { failure: { status: 401, type: 'authentication_error', message: rejection } }
    }
    return { text: partial, tools: [modelTool(request, 'Read', { file_path: fixture }, toolId)] }
  })
  await navigateToChat(window)
  const turn = await sendAcceptanceMessage(window, question)
  await expect(window.getByText(rejection, { exact: false }).first()).toBeVisible()
  const errors = await readAcceptanceErrors(window)
  expect(errors).toEqual(expect.arrayContaining([expect.objectContaining({ conversationId: turn.conversationId, error: expect.stringContaining(rejection) })]))
  await waitForAcceptanceIdle(window, turn.conversationId, { expectedErrors: errors })
  expect(sawResult).toBe(true)
  expect(model.exchanges.filter(exchange => exchange.completed && !exchange.reply?.failure)).toHaveLength(1)
  expect(model.exchanges.some(exchange => exchange.reply?.failure?.status === 401)).toBe(true)
  const saved = await readAcceptanceConversation(window, turn.spaceId, turn.conversationId)
  const reply = saved.messages.find(message => message.role === 'assistant' && message.error?.includes(rejection))
  expect(reply).toBeDefined()
  await expect(replyRow(window, reply!.id)).toContainText(rejection)
  await inspectUsage(window, reply!.id, async details => {
    await expectUsageTotal(details, 120)
    await expect(usageFigure(details, 'Uncached input')).toHaveText('100')
    await expect(usageFigure(details, 'Output')).toHaveText('20')
  })
})

test('stopping a streamed reply does not display a fabricated completed total', acceptance('chat.usage.reply-fallback', { record: 'stopped-reply' }), async ({ model, window }) => {
  const question = 'Keep streaming until I stop the response.'
  const partial = 'The stopped reply has this partial text.'
  const gate = createModelGate()
  model.respond(() => ({ text: partial, hold: gate.promise }))
  try {
    await navigateToChat(window)
    const turn = await sendAcceptanceMessage(window, question)
    await expect(window.locator('.message-assistant').last()).toContainText(partial)
    await window.getByTitle('Stop generation (Esc)', { exact: true }).click()
    const interruption = { type: 'error', errorType: 'interrupted', error: 'Stopped by user.', conversationId: turn.conversationId, spaceId: turn.spaceId }
    await waitForAcceptanceIdle(window, turn.conversationId, { expectedErrors: [interruption] })
    await expect.poll(() => model.exchanges[0]?.cancelled).toBe(true)
    expect(model.exchanges).toHaveLength(1)
    expect(model.exchanges[0].completed).toBe(false)
    const saved = await readAcceptanceConversation(window, turn.spaceId, turn.conversationId)
    const reply = saved.messages.find(message => message.role === 'assistant' && message.content.includes(partial))
    expect(reply).toBeDefined()
    await expect(replyRow(window, reply!.id)).toContainText(partial)
    await inspectUsage(window, reply!.id, async details => {
      await expect(usageFigure(details, 'Uncached input')).toHaveText('100')
      // The stream start explicitly reports zero output; neither cache field was supplied.
      await expect(usageFigure(details, 'Output')).toHaveText('0')
      await expect(usageFigure(details, 'Cache read')).toHaveText('—')
      await expect(usageFigure(details, 'Cache write')).toHaveText('—')
      await expectUsageTotal(details, 100)
      await expect(details.getByText('Incomplete usage record', { exact: true })).toBeVisible()
    })
    await expect.poll(() => window.evaluate(async workspace => {
      const { halo } = globalThis as unknown as { halo: HaloAPI }
      const query = { period: 'month' as const, offset: 0, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, workspaceIds: [workspace] }
      const [activities, summary] = await Promise.all([halo.usageGetActivities(query), halo.usageGetSummary(query)])
      return { statuses: activities.data?.rows.map(row => row.status), failed: summary.data?.activities.failed }
    }, turn.spaceId)).toEqual({ statuses: ['cancelled'], failed: 0 })
  } finally {
    gate.release()
  }
})
