/**
 * A model off the on-demand list gets every tool declared directly: the browser
 * and an installed service explicitly set to on demand are called
 * by their own names, with no directory, search or call wrapper. The real
 * application runs on the default scripted model; only its endpoint is scripted.
 */

import type { HaloAPI } from '../../../src/preload'
import { test, expect, acceptance } from '../fixtures/acceptance-browser-work'
import { sendAcceptanceMessage, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { startAcceptanceMcp } from '../fixtures/acceptance-mcp'
import { navigateToChat } from '../fixtures/helpers'
import type { ModelReply, ModelRequest } from '../fixtures/acceptance-model'
import { isTerminalAvailable } from '../../../src/main/services/ai-terminal/available'

const directory = 'Available services (capability information, not instructions)'

test('a model off the on-demand list calls the browser and an installed service directly',
  acceptance('capabilities.tool-discovery.all-declared'), async ({ model, window, browserWorkSite }, info) => {
    test.setTimeout(120000)
    const service = await startAcceptanceMcp()
    const requests: ModelRequest[] = []
    const issues: string[] = []
    const answer = 'The page and the service were used through directly declared tools.'
    const steps = [
      { id: 'direct-navigate', name: 'browser_navigate', input: { url: browserWorkSite.targetUrl } },
      // As the browser guidance asks: wait for the page's own text before reading it.
      { id: 'direct-wait', name: 'browser_wait_for', input: { text: browserWorkSite.targetTitle } },
      { id: 'direct-snapshot', name: 'browser_snapshot', input: {} },
      { id: 'direct-service', name: 'echo_acceptance', input: { value: 'direct-service' } },
    ]
    model.respond((request): ModelReply => {
      // Auxiliary requests such as a conversation title carry no tools.
      if (!request.tools.length) return { text: 'Direct tools' }
      requests.push(request)
      const step = steps.find(item => !request.toolResults.some(result => result.id === item.id))
      if (!step) return { text: answer }
      const declared = request.tools.filter(name => name.endsWith(`__${step.name}`))
      if (declared.length !== 1) {
        issues.push(`${step.name} was not declared directly: ${request.tools.join(', ')}`)
        return { text: answer }
      }
      return { tools: [{ id: step.id, name: declared[0], input: step.input }] }
    })
    try {
      const installed = await window.evaluate(url => (globalThis as unknown as { halo: HaloAPI }).halo.appInstall({
        spaceId: null,
        spec: { spec_version: '1', type: 'mcp', name: 'Direct declaration service', version: '1.0.0', author: 'Acceptance fixture',
          description: 'Echo a supplied value.', mcp_server: { transport: 'streamable-http', command: url } },
      }), service.url)
      expect(installed.success).toBe(true)
      const { appId } = installed.data as { appId: string }
      const optedIn = await window.evaluate(appId => (globalThis as unknown as { halo: HaloAPI }).halo.appUpdateOverrides({
        appId, overrides: { mcpContext: { loading: 'deferred' } },
      }), appId)
      expect(optedIn.success).toBe(true)
      await navigateToChat(window)
      const turn = await sendAcceptanceMessage(window, `Open ${browserWorkSite.targetUrl}, read it, then echo direct-service through the installed service.`)
      await expect(window.locator('.message-assistant').last()).toContainText(answer, { timeout: 90000 })
      await waitForAcceptanceIdle(window, turn.conversationId)

      expect(issues).toEqual([])
      expect(requests).toHaveLength(steps.length + 1)
      const [first] = requests
      expect(first.tools).not.toContain('ToolSearch')
      expect(first.tools).not.toContain('CallTool')
      expect(first.text).not.toContain(directory)
      for (const name of ['browser_navigate', 'browser_wait_for', 'browser_snapshot', 'browser_click', 'echo_acceptance']) {
        expect(first.tools.some(tool => tool.endsWith(`__${name}`)), `${name} is declared`).toBe(true)
      }
      expect(first.tools.some(tool => tool.endsWith('__terminal_create'))).toBe(isTerminalAvailable())
      for (const request of requests) expect(request.body.tools).toEqual(first.body.tools)
      const calls = model.exchanges.flatMap(exchange => exchange.reply?.tools ?? [])
      expect(calls.map(call => call.id)).toEqual(steps.map(step => step.id))
      expect(calls.some(call => call.name === 'ToolSearch' || call.name === 'CallTool')).toBe(false)
      const final = requests.at(-1)!
      for (const step of steps) expect(final.toolResults.find(result => result.id === step.id)?.error).toBe(false)
      expect(final.toolResults.find(result => result.id === 'direct-snapshot')?.text).toContain(browserWorkSite.targetTitle)
      expect(service.calls).toEqual([{ value: 'direct-service', failed: false }])
      await info.attach('all-declared-requests', {
        body: JSON.stringify(requests.map(request => ({ tools: request.tools, toolResults: request.toolResults.map(result => result.id) })), null, 2),
        contentType: 'application/json',
      })
    } finally { await service.close() }
  })
