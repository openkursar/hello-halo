import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Page } from '@playwright/test'
import {
  test as appTest, expect, acceptance, readAcceptanceConversation, readAcceptanceErrors,
  sendAcceptanceMessage, waitForAcceptanceIdle,
} from '../fixtures/acceptance-app'
import { navigateToChat } from '../fixtures/helpers'

type Reply = 'plain-text' | 'json' | 'html-page'

interface Refusal {
  status: number
  contentType: string
  body: string
  /** What a person should read, and the category the connection test files it under. */
  reason: string
  category: string
}

const PLAIN_TEXT_REASON = 'ip blacklist denied: the test gateway does not serve office or development networks; contact the gateway administrator if your exit IP is correct.'
const JSON_REASON = 'The request was rejected: unsupported parameter max_tokens'
const PAGE_TITLE = 'HTTP Status 404 – Not Found'

const REFUSALS: Record<Reply, Refusal> = {
  'plain-text': {
    status: 403,
    contentType: 'text/plain;charset=UTF-8',
    body: PLAIN_TEXT_REASON,
    reason: PLAIN_TEXT_REASON,
    category: 'Access denied - check API key permissions',
  },
  json: {
    status: 400,
    contentType: 'application/json',
    body: JSON.stringify({ error: { message: JSON_REASON, type: 'invalid_request_error' } }),
    reason: JSON_REASON,
    category: 'Connection failed',
  },
  'html-page': {
    status: 404,
    contentType: 'text/html;charset=utf-8',
    body: `<!doctype html><html lang="en"><head><title>${PAGE_TITLE}</title><style type="text/css">h1 {color:white;background-color:#525D76;}</style></head>`
      + `<body><h1>${PAGE_TITLE}</h1><hr class="line" /><p><b>Type</b> Status Report</p><p><b>Message</b> Not found</p><p><b>Description</b> The origin server did not find a current representation for the target resource or is not willing to disclose that one exists.</p>`
      + '<hr class="line" /><h3>Apache Tomcat/9.0.65</h3></body></html>',
    reason: PAGE_TITLE,
    category: 'API endpoint not found - check URL',
  },
}

interface Gateway { url: string; chatRequests: () => number; close: () => Promise<void> }

/** A model gateway that refuses every request the same way. */
async function startRefusingGateway(refusal: Refusal): Promise<Gateway> {
  let chatRequests = 0
  const server: Server = createServer((request, response) => {
    if (request.method === 'POST' && request.url?.endsWith('/chat/completions')) chatRequests += 1
    request.resume()
    request.on('end', () => {
      response.writeHead(refusal.status, { 'content-type': refusal.contentType })
      response.end(refusal.body)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`,
    chatRequests: () => chatRequests,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }),
  }
}

function gatewayTest(reply: Reply) {
  return appTest.extend<{ gateway: Gateway }>({
    gateway: async ({}, use) => {
      const gateway = await startRefusingGateway(REFUSALS[reply])
      try { await use(gateway) } finally { await gateway.close() }
    },
    aiSource: async ({ gateway }, use) => {
      await use({ provider: 'openai', apiType: 'chat_completions', apiKey: 'local-refusing-gateway', apiUrl: gateway.url, model: 'gateway-model' })
    },
  })
}

async function testConnection(window: Page, apiKey: string, apiUrl: string) {
  return window.evaluate(async ({ apiKey, apiUrl }) => {
    const halo = (globalThis as unknown as { halo: { validateApi(key: string, url: string, provider: string, model: string): Promise<{ success: boolean; data?: { valid: boolean; message?: string; detail?: string } }> } }).halo
    return halo.validateApi(apiKey, apiUrl, 'openai', 'gateway-model')
  }, { apiKey, apiUrl })
}

for (const reply of ['plain-text', 'json', 'html-page'] as const) {
  const refusal = REFUSALS[reply]
  const test = gatewayTest(reply)
  test.setTimeout(120000)

  test(`a ${reply} refusal from the model gateway is shown in the chat as its reason`, acceptance('chat.provider-replies.gateway-refusal', { reply }), async ({ gateway, window }, info) => {
    const question = `Gateway refusal question ${randomUUID()}`
    await navigateToChat(window)
    const failed = await sendAcceptanceMessage(window, question)
    await expect(window.getByText(refusal.reason, { exact: false }).first()).toBeVisible({ timeout: 20000 })
    const errors = await readAcceptanceErrors(window)
    expect(errors.length).toBeGreaterThan(0)
    for (const error of errors) expect(error).toMatchObject({ type: 'error', conversationId: failed.conversationId, error: expect.stringContaining(refusal.reason) })
    await waitForAcceptanceIdle(window, failed.conversationId, { expectedErrors: errors })

    // A refusal is not retried: the same request would be refused again.
    await window.waitForTimeout(4000)
    expect(gateway.chatRequests()).toBe(1)

    const stored = await readAcceptanceConversation(window, failed.spaceId, failed.conversationId)
    expect(stored.messages.some(message => message.error?.includes(refusal.reason))).toBe(true)
    expect(stored.messages.some(message => message.role === 'assistant' && message.content.trim() && !message.error)).toBe(false)
    if (reply === 'html-page') {
      for (const error of errors) expect(JSON.stringify(error)).not.toMatch(/<\/?(html|body|style|h1)/i)
      await expect(window.locator('body')).not.toContainText('<!doctype')
    }
    await info.attach('gateway-refusal-chat', { body: JSON.stringify({ reply, errors, requests: gateway.chatRequests() }), contentType: 'application/json' })
  })

  test(`a ${reply} refusal from the model gateway is shown by the connection test beside its category`, acceptance('chat.provider-replies.gateway-refusal-connection-test', { reply }), async ({ gateway, window }, info) => {
    const result = await testConnection(window, 'local-refusing-gateway', gateway.url)
    expect(result).toMatchObject({
      success: true,
      data: { valid: false, message: refusal.category, detail: refusal.reason },
    })
    await info.attach('gateway-refusal-connection-test', { body: JSON.stringify(result), contentType: 'application/json' })
  })
}
