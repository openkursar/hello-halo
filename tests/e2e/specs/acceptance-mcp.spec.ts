import type { HaloAPI } from '../../../src/preload'
import { test, expect, acceptance, sendAcceptanceMessage, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { startAcceptanceMcp } from '../fixtures/acceptance-mcp'
import { replyWithModelTool } from '../fixtures/acceptance-tool-discovery'
import { navigateToApps, navigateToChat } from '../fixtures/helpers'
import { ON_DEMAND_SCRIPTED_MODEL, SCRIPTED_MODEL } from '../fixtures/acceptance-scripted-model'
import { installMcpConnection, openMcpLibrary } from '../fixtures/acceptance-mcp-recovery'
import type { ModelRequest } from '../fixtures/acceptance-model'
import { installRemoteLoopbackGuard, readRemoteLoopbackGuard } from '../fixtures/acceptance-remote-lifecycle'
import { seedLegacyMcpToolChoices } from '../fixtures/acceptance-mcp-context'

test.use({ scriptedModel: ON_DEMAND_SCRIPTED_MODEL })

test('an MCP connection installed through the UI executes real tools and reports operation and connection failures', acceptance('capabilities.connections.tool-call'), async ({ model, window }, testInfo) => {
  test.setTimeout(150000)
  const service = await startAcceptanceMcp()
  const issues: string[] = []
  model.respond(request => {
    if (request.lastUserText.includes('Use the connected service successfully.')) {
      const result = request.toolResults.find(result => result.id === 'successful-service-call')
      if (!result) return replyWithModelTool(request, 'echo_acceptance', { value: 'original-request' }, 'successful-service-call', issues)
      expect(result.text).toContain('Service receipt: original-request')
      return { text: 'The connected service returned original-request.' }
    }
    if (request.lastUserText.includes('Use the service while its operation is failing.')) {
      const result = request.toolResults.find(result => result.id === 'failed-service-call')
      if (!result) return replyWithModelTool(request, 'echo_acceptance', { value: 'failing-request' }, 'failed-service-call', issues)
      expect(result.text).toContain('The requested service operation failed. No result was produced.')
      return { text: 'The service operation failed. It did not produce the requested result.' }
    }
    if (request.lastUserText.includes('Try the recovered service.')) {
      const result = request.toolResults.find(result => result.id === 'recovered-service-call')
      if (!result) return replyWithModelTool(request, 'echo_acceptance', { value: 'recovered-request' }, 'recovered-service-call', issues)
      expect(result.text).toContain('Service receipt: recovered-request')
      return { text: 'The recovered service returned recovered-request.' }
    }
    throw new Error(`Unexpected MCP scenario model request ${request.sequence}`)
  })
  try {
    await navigateToApps(window)
    await window.getByRole('button', { name: 'Capability library', exact: true }).click()
    await window.getByRole('button', { name: 'MCP connections', exact: true }).click()
    await window.getByRole('button', { name: 'Manual Add MCP', exact: true }).click()
    const dialog = window.getByRole('dialog', { name: 'Add connection', exact: true })
    await dialog.getByPlaceholder('e.g. my-mcp-server', { exact: true }).fill('Acceptance echo')
    await dialog.locator('select:has(option[value="streamable-http"])').selectOption('streamable-http')
    await dialog.getByPlaceholder('https://...', { exact: true }).fill(service.url)
    await dialog.getByRole('button', { name: 'Create connection', exact: true }).click()
    await expect(dialog.getByText('Connections saved.', { exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: 'Test connection', exact: true }).click()
    await expect(dialog.getByRole('status')).toHaveText('Connected')
    expect(service.requests.some(request => request.method === 'initialize')).toBe(true)
    expect(service.requests.some(request => request.method === 'tools/list')).toBe(true)
    await dialog.getByRole('button', { name: 'Done', exact: true }).click()

    await navigateToChat(window)
    const success = await sendAcceptanceMessage(window, 'Use the connected service successfully.')
    await expect(window.locator('.message-assistant').last()).toContainText('The connected service returned original-request.')
    await waitForAcceptanceIdle(window, success.conversationId)
    const discoveryRequests = model.exchanges.map(exchange => exchange.request)
    expect(discoveryRequests[0].tools).toEqual(expect.arrayContaining(['ToolSearch', 'CallTool']))
    expect(discoveryRequests[0].tools.some(name => name.endsWith('__echo_acceptance'))).toBe(false)
    expect(discoveryRequests.every(request => JSON.stringify(request.body.tools) === JSON.stringify(discoveryRequests[0].body.tools))).toBe(true)
    expect(service.calls).toEqual([{ value: 'original-request', failed: false }])
    service.failTools(true)
    const failure = await sendAcceptanceMessage(window, 'Use the service while its operation is failing.')
    await expect(window.locator('.message-assistant').last()).toContainText('The service operation failed. It did not produce the requested result.')
    await waitForAcceptanceIdle(window, failure.conversationId)
    expect(service.calls).toEqual([{ value: 'original-request', failed: false }, { value: 'failing-request', failed: true }])

    await navigateToApps(window)
    await window.getByRole('button', { name: 'Capability library', exact: true }).click()
    await window.getByRole('button', { name: 'MCP connections', exact: true }).click()
    await window.getByRole('heading', { name: 'Acceptance echo', exact: true, level: 3 }).click()
    const configuration = window.getByRole('heading', { name: 'Configuration', exact: true }).locator('..')
    service.setAvailable(false)
    await configuration.getByRole('button', { name: 'Test connection', exact: true }).click()
    await expect(window.getByText('The MCP server failed to connect.', { exact: true })).toBeVisible({ timeout: 30000 })
    expect(service.requests.some(request => request.status === 503)).toBe(true)
    service.setAvailable(true)
    service.failTools(false)
    await configuration.getByRole('button', { name: 'Test connection', exact: true }).click()
    await expect(window.getByText('The MCP server failed to connect.', { exact: true })).toHaveCount(0)
    await expect(window.getByText('Connected', { exact: true })).toBeVisible()
    await navigateToChat(window)
    const recovered = await sendAcceptanceMessage(window, 'Try the recovered service.')
    await expect(window.locator('.message-assistant').last()).toContainText('The recovered service returned recovered-request.')
    await waitForAcceptanceIdle(window, recovered.conversationId)
    expect(issues).toEqual([])
    expect(service.calls).toHaveLength(3)
    expect(service.calls.at(-1)).toEqual({ value: 'recovered-request', failed: false })
  } finally {
    await testInfo.attach('external-mcp-exchanges', { body: JSON.stringify({ requests: service.requests, calls: service.calls }, null, 2), contentType: 'application/json' })
    await service.close()
  }
})

test.describe('saved MCP tool choices', () => {
  test.use({ scriptedModel: SCRIPTED_MODEL })

  test('older disabled-tool values still apply after reopening Halo', acceptance('capabilities.connections.retain-disabled-tools'),
    async ({ acceptanceApp, model, window }) => {
      const service = await startAcceptanceMcp(['archived.lookup', 'legacy.lookup', 'legacy_lookup'])
      const requests: ModelRequest[] = []
      const prefix = 'mcp__upgrade-connection__'
      const callId = 'enabled-connection-tool'
      const answer = 'The connection check is complete.'
      model.respond(request => {
        if (!request.tools.length) return { text: 'Connection check' }
        requests.push(request)
        if (request.toolResults.some(result => result.id === callId)) return { text: answer }
        const enabled = request.tools.filter(tool => tool.startsWith(`${prefix}legacy_lookup`))
        return enabled.length === 1 ? { tools: [{ id: callId, name: enabled[0], input: { value: 'enabled-sibling' } }] } : { text: answer }
      })
      try {
        const connection = await installMcpConnection(window, 'upgrade-connection', service.url)
        const page = await acceptanceApp.restart(profile => seedLegacyMcpToolChoices(profile, connection.id, ['archived_lookup', 'legacy.lookup']))
        await navigateToChat(page)
        const turn = await sendAcceptanceMessage(page, 'Use the enabled tool on the connection.')
        await expect(page.locator('.message-assistant').last()).toContainText(answer)
        await waitForAcceptanceIdle(page, turn.conversationId)

        expect(requests.length).toBeGreaterThanOrEqual(2)
        for (const request of requests) {
          const tools = request.tools.filter(tool => tool.startsWith(prefix))
          expect(tools).toHaveLength(1)
          expect(tools[0]).toMatch(/^mcp__upgrade-connection__legacy_lookup_h[0-9a-f]{16}$/)
        }
        expect(requests.flatMap(request => request.toolResults).some(result =>
          result.id === callId && !result.error && result.text.includes('Service receipt: enabled-sibling'))).toBe(true)
        expect(service.exchanges.filter(exchange => exchange.method === 'tools/call')).toMatchObject([
          { toolName: 'legacy_lookup', value: 'enabled-sibling' },
        ])
      } finally { await service.close() }
    })

  test('the card disables only the chosen original name across a restart', acceptance('capabilities.connections.exact-tool-switch'),
    async ({ acceptanceApp, model, window }) => {
      const service = await startAcceptanceMcp(['record.lookup', 'record_lookup'])
      const requests: ModelRequest[] = []
      const callId = 'remaining-lookup'
      const prefix = 'mcp__exact-connection__'
      const answer = 'The enabled lookup was checked.'
      model.respond(request => {
        const tools = request.tools.filter(tool => tool.startsWith(prefix))
        if (!request.tools.length) return { text: 'Tool switch' }
        requests.push(request)
        if (tools.length !== 1 || request.toolResults.some(result => result.id === callId)) return { text: answer }
        return { tools: [{ id: callId, name: tools[0], input: { value: 'enabled-dotted-tool' } }] }
      })
      try {
        const connection = await installMcpConnection(window, 'exact-connection', service.url)
        await openMcpLibrary(window)
        await window.getByRole('heading', { name: 'exact-connection', level: 3, exact: true }).click()
        await window.getByRole('button', { name: /Tools provided by this server/ }).click()
        const dotted = window.getByRole('switch', { name: 'record.lookup', exact: true })
        const underscore = window.getByRole('switch', { name: 'record_lookup', exact: true })
        await expect(dotted).toBeChecked()
        await underscore.click()
        await expect(underscore).not.toBeChecked()
        await expect(dotted).toBeChecked()
        await expect.poll(async () => window.evaluate(async appId => {
          const result = await (globalThis as unknown as { halo: HaloAPI }).halo.appGet(appId)
          return (result.data as import('../../../src/shared/apps/app-types').InstalledApp).userOverrides.disabledToolNames
        }, connection.id)).toEqual(['record_lookup'])

        const page = await acceptanceApp.restart()
        await navigateToChat(page)
        const turn = await sendAcceptanceMessage(page, 'Call the remaining lookup.')
        await expect(page.locator('.message-assistant').last()).toContainText(answer)
        await waitForAcceptanceIdle(page, turn.conversationId)
        expect(requests.flatMap(request => request.toolResults).some(result =>
          result.id === callId && !result.error && result.text.includes('Service receipt: enabled-dotted-tool'))).toBe(true)
        expect(service.exchanges.filter(exchange => exchange.method === 'tools/call')).toMatchObject([
          { toolName: 'record.lookup', value: 'enabled-dotted-tool' },
        ])
      } finally { await service.close() }
    })
})

test.describe('HTTP tool choices', () => {
  test.use({ scriptedModel: SCRIPTED_MODEL })

  test('the existing API replaces and clears tool choices from the card', acceptance('capabilities.connections.tool-switch-api'),
    async ({ acceptanceApp, window, model }) => {
      const service = await startAcceptanceMcp(['record.lookup', 'record_lookup'])
      const prefix = 'mcp__http-connection__'
      const answer = 'The tool declarations were checked.'
      const seen: string[][] = []
      model.respond(request => {
        if (!request.tools.length) return { text: 'Connection tools' }
        seen.push(request.tools.filter(name => name.startsWith(prefix)))
        return { text: answer }
      })
      try {
        const { id } = await installMcpConnection(window, 'http-connection', service.url)
        await openMcpLibrary(window)
        await window.getByRole('heading', { name: 'http-connection', level: 3, exact: true }).click()
        await window.getByRole('button', { name: /Tools provided by this server/ }).click()
        const dotted = window.getByRole('switch', { name: 'record.lookup', exact: true })
        await dotted.click()
        await expect(dotted).not.toBeChecked()
        await acceptanceApp.app.evaluate(installRemoteLoopbackGuard)
        const listener = await window.evaluate(() => (globalThis as unknown as { halo: HaloAPI }).halo.enableRemoteAccess(0))
        const snapshot = await acceptanceApp.app.evaluate(readRemoteLoopbackGuard)
        expect(listener.success).toBe(true)
        expect(snapshot.violations).toEqual([])
        const endpoint = snapshot.attempts.find(attempt => attempt.listening && attempt.actual?.address === '127.0.0.1')?.actual
        const authorization = (listener.data as { server: { token: string | null } }).server.token
        expect(!!endpoint && !!authorization).toBe(true)
        const url = `http://127.0.0.1:${endpoint!.port}/api/apps/${encodeURIComponent(id)}`
        const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${authorization}` }
        const write = async (disabledTools: string[] | null) => {
          const response = await fetch(`${url}/overrides`, { method: 'PATCH', headers, body: JSON.stringify({ disabledTools }) })
          expect((await response.json()).success).toBe(true)
          return (await (await fetch(url, { headers })).json()).data.userOverrides.disabledTools ?? []
        }
        const declarations = async (message: string) => {
          seen.length = 0
          const turn = await sendAcceptanceMessage(window, message)
          await expect(window.locator('.message-assistant').last()).toContainText(answer)
          await waitForAcceptanceIdle(window, turn.conversationId)
          expect(seen.length).toBeGreaterThan(0)
          return seen[0]
        }
        expect(await write(['record_lookup'])).toEqual(['record_lookup'])
        await navigateToChat(window)
        const one = await declarations('Check the tool list after the API replacement.')
        expect(one).toHaveLength(1)
        for (const [index, clear] of [[], null].entries()) {
          expect(await write(clear)).toEqual([])
          const both = await declarations(`Check the tool list after API clear ${index}.`)
          expect(both).toHaveLength(2)
          expect(both).toContain(one[0])
          if (index === 0) expect(await write(['record_lookup'])).toEqual(['record_lookup'])
        }
        expect((await window.evaluate(() => (globalThis as unknown as { halo: HaloAPI }).halo.disableRemoteAccess())).success).toBe(true)
        expect(await acceptanceApp.app.evaluate((_electron, port) => {
          const state = globalThis as unknown as { acceptanceRemoteBinding: { restore(port: number): unknown } }
          return state.acceptanceRemoteBinding.restore(port)
        }, endpoint!.port)).toEqual({ restored: true, violations: [] })
      } finally { await service.close() }
    })
})
