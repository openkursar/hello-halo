import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { HaloAPI } from '../../../src/preload'
import { test, expect, acceptance, sendAcceptanceMessage, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { replyWithModelTool } from '../fixtures/acceptance-tool-discovery'
import { collaboratorReceipt, hasRetiredDailyTeamTool, type CollaboratorReceipt } from '../fixtures/acceptance-collaboration'
import { seedManagedConversation, seedManagedSpace } from '../fixtures/acceptance-management'
import { navigateToChat } from '../fixtures/helpers'
import { initialUserInput, type ModelRequest, type ModelReply } from '../fixtures/acceptance-model'
import { test as browserTest, snapshotUid } from '../fixtures/acceptance-browser-work'
import { ON_DEMAND_SCRIPTED_MODEL } from '../fixtures/acceptance-scripted-model'
import { isTerminalAvailable } from '../../../src/main/services/ai-terminal/available'

test.use({ scriptedModel: ON_DEMAND_SCRIPTED_MODEL })

const menuButton = 'Add files, context and capabilities'

type CapabilityStep = { name: string; input: Record<string, unknown> | ((request: ModelRequest) => Record<string, unknown>) }

function capabilityScript(steps: CapabilityStep[]) {
  const requests: ModelRequest[] = []
  const issues: string[] = []
  return {
    requests, issues,
    respond(request: ModelRequest): ModelReply {
      requests.push(request)
      for (const [index, step] of steps.entries()) {
        if (request.toolResults.some(result => result.id === `capability-${index}`)) continue
        try {
          return replyWithModelTool(request, step.name, typeof step.input === 'function' ? step.input(request) : step.input, `capability-${index}`, issues)
        } catch (error) {
          issues.push(String(error))
          return { text: 'Capability script stopped.' }
        }
      }
      return { text: 'The bounded capability task is complete.' }
    },
  }
}

function capabilityResult(request: ModelRequest, index: number): string {
  const result = request.toolResults.find(item => item.id === `capability-${index}`)
  if (!result || result.error) throw new Error(`Missing successful capability result ${index}: ${result?.text}`)
  return result.text
}

function assertCapabilityDeclarations(request: ModelRequest) {
  for (const name of ['browser_navigate', 'browser_snapshot', 'browser_fill']) {
    expect(request.tools.some(tool => tool.endsWith(`__${name}`))).toBe(true)
  }
  expect(request.tools.some(name => name.includes('__terminal_'))).toBe(false)
  expect(request.tools).toEqual(expect.arrayContaining(['ToolSearch', 'CallTool']))
  expect(request.text.includes('ai-terminal')).toBe(isTerminalAvailable())
  const wire = JSON.stringify(request.body)
  expect(wire).not.toContain('## AI Terminal')
  expect(wire).not.toContain('### Core Workflow')
  expect(request.tools.some(name => name.endsWith('__read_halo_doc'))).toBe(true)
  expect(request.tools.some(name => name.endsWith('__halo_api_ref'))).toBe(true)
  expect(request.tools.some(name => name.endsWith('__spawn_agent'))).toBe(true)
}

function assertStableDiscovery(requests: ModelRequest[], service: string) {
  assertCapabilityDeclarations(requests[0])
  for (const request of requests) {
    expect(request.body.tools).toEqual(requests[0].body.tools)
    expect(request.body.system).toEqual(requests[0].body.system)
  }
  const final = requests.at(-1)!
  const definitions = final.toolResults.flatMap(result => {
    try {
      const payload = JSON.parse(result.text)
      if (payload.invoke_via === 'CallTool' && Array.isArray(payload.targets)) {
        return payload.targets.map((target: Record<string, unknown>) => ({
          ...target, name: target.tool, input_schema: target.arguments_schema,
        }))
      }
      return payload.tools ?? []
    } catch { return [] }
  }) as Array<{ name: string; version?: string; already_loaded?: boolean; description?: string; input_schema?: unknown; usage_guide?: string }>
  const discovered = definitions.filter(tool => tool.name.includes(`__${service}__`))
  expect(discovered.length).toBeGreaterThan(0)
  expect(discovered.filter(tool => tool.usage_guide)).toHaveLength(1)
  expect(discovered.find(tool => tool.usage_guide)?.usage_guide!.length).toBeGreaterThan(100)
  const complete = new Map<string, string>()
  for (const definition of discovered) {
    expect(definition.version).toBeTruthy()
    if (definition.already_loaded) {
      expect(complete.get(definition.name)).toBe(definition.version)
      expect(definition.usage_guide).toBeUndefined()
    } else {
      expect(definition.description).toBeTruthy()
      expect(definition.input_schema).toBeTruthy()
      complete.set(definition.name, definition.version!)
    }
  }
}

async function assertAutomaticCapabilities(window: import('@playwright/test').Page) {
  await window.getByRole('button', { name: menuButton, exact: true }).click()
  const capabilities = window.getByRole('group', { name: 'Capabilities', exact: true })
  await expect(capabilities).toContainText('AI will automatically use these when needed')
  const names = [/^Web Control/, /^Team Collaboration/, ...(process.platform === 'linux' ? [] : [/^AI Terminal/]), /^Text Recognition/, /^Operate Halo/]
  for (const name of names) {
    await expect(capabilities.getByRole('menuitem', { name })).toHaveCount(1)
  }
  await expect(capabilities.getByRole('menuitemcheckbox')).toHaveCount(0)
  // The entry is aria-disabled, which Playwright's actionability check refuses; a person can still click it.
  await capabilities.getByRole('menuitem', { name: /^Web Control/ }).click({ force: true })
  await expect(capabilities).toBeVisible()
  await window.keyboard.press('Escape')
  await expect(capabilities).toHaveCount(0)
}

test('ordinary conversation declares browser tools but keeps terminal tools on demand', acceptance('chat.capabilities.ordinary-context'), async ({ model, window }, info) => {
  const requests: ModelRequest[] = []
  model.respond(request => { requests.push(request); return { text: 'Four.' } })
  await navigateToChat(window)
  const turn = await sendAcceptanceMessage(window, 'What is two plus two?')
  await expect(window.locator('.message-assistant').last()).toContainText('Four.')
  await waitForAcceptanceIdle(window, turn.conversationId)
  expect(requests).toHaveLength(1)
  assertCapabilityDeclarations(requests[0])
  expect(requests[0].text.split('Collaborators are separate agents that work in their own context.').length - 1).toBe(1)
  expect(model.exchanges.flatMap(exchange => exchange.reply?.tools ?? [])).toEqual([])
  await info.attach('ordinary-capability-request', { body: JSON.stringify(requests, null, 2), contentType: 'application/json' })
})

browserTest('browser navigates directly from the first request and reuses fixed declarations', acceptance('chat.capabilities.browser-discovery'), async ({ model, window, browserWorkSite }, info) => {
  browserTest.setTimeout(120000)
  const script = capabilityScript([
    { name: 'browser_navigate', input: { url: browserWorkSite.targetUrl } },
    { name: 'browser_snapshot', input: {} },
    { name: 'browser_fill', input: request => ({ uid: snapshotUid(capabilityResult(request, 1), 'textbox', 'Draft'), value: 'First browser marker' }) },
    { name: 'browser_snapshot', input: {} },
    { name: 'browser_fill', input: request => ({ uid: snapshotUid(capabilityResult(request, 3), 'textbox', 'Draft'), value: 'Repeated browser marker' }) },
    { name: 'browser_snapshot', input: {} },
  ])
  model.respond(script.respond)
  await navigateToChat(window)
  await assertAutomaticCapabilities(window)
  const turn = await sendAcceptanceMessage(window, `Open ${browserWorkSite.targetUrl}, fill Draft, then replace it and verify each result.`)
  await expect(window.locator('.message-assistant').last()).toContainText('The bounded capability task is complete.', { timeout: 90000 })
  await waitForAcceptanceIdle(window, turn.conversationId)
  expect(script.issues).toEqual([])
  assertCapabilityDeclarations(script.requests[0])
  for (const request of script.requests) {
    expect(request.body.tools).toEqual(script.requests[0].body.tools)
    expect(request.body.system).toEqual(script.requests[0].body.system)
  }
  expect(model.exchanges[0].reply?.tools?.map(tool => tool.name)).toEqual([expect.stringMatching(/__browser_navigate$/)])
  const calls = model.exchanges.flatMap(exchange => exchange.reply?.tools ?? [])
  expect(calls).toHaveLength(6)
  expect(calls.every(tool => /__browser_/.test(tool.name) && script.requests[0].tools.includes(tool.name))).toBe(true)
  expect(capabilityResult(script.requests.at(-1)!, 3)).toContain('First browser marker')
  expect(capabilityResult(script.requests.at(-1)!, 5)).toContain('Repeated browser marker')
  await info.attach('browser-direct-requests', { body: JSON.stringify({ requests: script.requests, exchanges: model.exchanges }, null, 2), contentType: 'application/json' })
})

test('terminal discovers full usage and closes only its own pty', acceptance('chat.capabilities.terminal-discovery'), async ({ model, window }, info) => {
  test.setTimeout(120000)
  const session = (request: ModelRequest) => {
    const id = capabilityResult(request, 0).match(/\(id: ([^)]+)\)/)?.[1]
    if (!id) throw new Error('The actual terminal creation returned no session id')
    return id
  }
  const script = capabilityScript([
    { name: 'terminal_create', input: { title: 'Isolated deferred terminal' } },
    { name: 'terminal_write', input: request => ({ session: session(request), input: "printf 'DEFERRED_PTY_MARKER\\n'", timeout: 5 }) },
    { name: 'terminal_read', input: request => ({ session: session(request), mode: 'screen' }) },
    { name: 'terminal_kill', input: request => ({ session: session(request) }) },
    { name: 'terminal_list', input: {} },
  ])
  model.respond(script.respond)
  await navigateToChat(window)
  await assertAutomaticCapabilities(window)
  const turn = await sendAcceptanceMessage(window, 'Create a temporary interactive terminal, print DEFERRED_PTY_MARKER, read its screen, and close only that terminal.')
  await expect(window.locator('.message-assistant').last()).toContainText('The bounded capability task is complete.', { timeout: 90000 })
  await waitForAcceptanceIdle(window, turn.conversationId)
  expect(script.issues).toEqual([])
  assertStableDiscovery(script.requests, 'ai-terminal')
  expect(script.requests[0].text).toMatch(/Bash for non-interactive jobs/)
  const final = script.requests.at(-1)!
  const guidance = final.toolResults.map(result => result.text).join('\n')
  expect(guidance).toContain('TaskOutput')
  expect(guidance).not.toContain('start a long-running process')
  expect(capabilityResult(final, 1)).toContain('DEFERRED_PTY_MARKER')
  expect(capabilityResult(final, 2)).toContain('DEFERRED_PTY_MARKER')
  expect(capabilityResult(final, 3)).toContain(`Killed session ${session(final)}`)
  await expect.poll(async () => {
    const response = await window.evaluate(() => (globalThis as unknown as { halo: HaloAPI }).halo.listTerminals())
    expect(response.success).toBe(true)
    return JSON.stringify(response.data)
  }).not.toContain(session(final))
  expect(model.exchanges.flatMap(exchange => exchange.reply?.tools ?? []).some(tool => tool.name.endsWith('__request_toolset'))).toBe(false)
  await info.attach('terminal-discovery-requests', { body: JSON.stringify({ requests: script.requests, exchanges: model.exchanges }, null, 2), contentType: 'application/json' })
})

test('a conversation creates a collaborator without a capability enablement request', acceptance('chat.capabilities.automatic'), async ({ model, window }, info) => {
  test.setTimeout(120000)
  const requests: ModelRequest[] = []
  const issues: string[] = []
  let created: CollaboratorReceipt | undefined
  let childStarted = false
  const assignment = 'CAPABILITY_BETA_CHECK: Verify that beta follows alpha.'
  model.respond(request => {
    requests.push(request)
    if (hasRetiredDailyTeamTool(request)) issues.push('A retired collaboration tool was advertised.')
    if (initialUserInput(request).includes(assignment)) { childStarted = true; return { text: 'Beta follows alpha.' } }
    const result = request.toolResults.find(item => item.id === 'automatic-collaborator')
    if (result) {
      try { created = collaboratorReceipt(result) } catch (error) { issues.push(String(error)) }
      return { text: 'The collaborator accepted the beta check.' }
    }
    return replyWithModelTool(request, 'spawn_agent', { prompt: assignment }, 'automatic-collaborator', issues)
  })
  await navigateToChat(window)
  await assertAutomaticCapabilities(window)
  const turn = await sendAcceptanceMessage(window, 'Ask a collaborator to check item beta.')
  await expect(window.locator('.message-assistant').last()).toContainText('The collaborator accepted the beta check.')
  await waitForAcceptanceIdle(window, turn.conversationId)
  await expect.poll(() => childStarted).toBe(true)
  expect(issues).toEqual([])
  expect(created?.handle).toBeTruthy()
  const association = await window.evaluate(id => (globalThis as unknown as { halo: HaloAPI }).halo.teamCollabForConversation(id), turn.conversationId)
  expect(association).toMatchObject({ success: true, data: { active: true } })
  expect(model.exchanges.flatMap(exchange => exchange.reply?.tools ?? []).some(tool => tool.name.endsWith('__request_toolset'))).toBe(false)
  await info.attach('automatic-capability-turn', { body: JSON.stringify({ turn, created, requests }, null, 2), contentType: 'application/json' })
})

test.describe('Operate Halo through dsh', () => {
  test.use({ sdkEngine: 'dsh', aiSource: async ({ model }, use) => {
    await use({ provider: 'openai', apiType: 'chat_completions', apiKey: 'local-scripted-endpoint', apiUrl: model.url, model: 'gpt-4o' })
  } })

  test('the owner can query workspace skills from the first turn', acceptance('chat.capabilities.dsh-operator'), async ({ model, window }) => {
    test.setTimeout(120000)
    const response = await window.evaluate(() => (globalThis as unknown as { halo: HaloAPI }).halo.getHaloSpace())
    expect(response.success).toBe(true)
    const home = response.data as { id: string; path: string }
    const folder = join(home.path, 'artifacts', '.agents', 'skills', 'local-operator-check')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), '---\nname: local-operator-check\ndescription: Isolated workspace skill\n---\nOnly for this workspace.', { flag: 'wx' })
    const script = capabilityScript([
      { name: 'halo_api_ref', input: { group: 'store' } },
      { name: 'bash', input: {
        command: `curl -fsS "$HALO_API_URL/api/skills/list" -H "Authorization: Bearer $HALO_API_TOKEN" -H 'Content-Type: application/json' -d '{"spaceId":"'"$HALO_SPACE_ID"'","q":"local-operator-check"}'`,
        description: 'Check workspace skill availability',
      } },
    ])
    model.respond(script.respond)
    await navigateToChat(window)
    const turn = await sendAcceptanceMessage(window, 'Use Operate Halo to find local-operator-check in my current workspace.')
    await expect(window.locator('.message-assistant').last()).toContainText('The bounded capability task is complete.', { timeout: 90000 })
    await waitForAcceptanceIdle(window, turn.conversationId)
    expect(script.issues).toEqual([])
    expect(turn.spaceId).toBe(home.id)
    expect(capabilityResult(script.requests.at(-1)!, 0)).toContain('/api/skills/list')
    const [output] = JSON.parse(capabilityResult(script.requests.at(-1)!, 1))
    expect(JSON.parse(output.text)).toMatchObject({
      success: true,
      data: { groups: [{ name: 'local-operator-check', copies: [{ scope: 'space', spaceId: turn.spaceId }] }] },
    })
  })
})

test('Halo can file a historical conversation through the sidebar API', acceptance('chat.capabilities.sidebar-categories'), async ({ model, window }) => {
  const chat = await seedManagedConversation(window, 'halo-temp', 'Release checklist', [{ role: 'user', content: 'Check release notes.' }])
  const url = '$HALO_API_URL/api/spaces/halo-temp/conversation-categories'
  const curl = 'curl -fsS -H "Authorization: Bearer $HALO_API_TOKEN" -H "Content-Type: application/json"'
  const read = { name: 'Bash', input: { command: `${curl} -d '{}' "${url}/read"` } }
  const script = capabilityScript([
    { name: 'halo_api_ref', input: { group: 'conversation' } },
    read,
    { name: 'Bash', input: request => {
      const { context, revision } = JSON.parse(capabilityResult(request, 1)).data
      const patch = {
        edit: { type: 'create', group: { id: 'new', name: 'Releases' } },
        moves: [{ ref: { kind: 'chat', conversationId: chat.id }, expected: null, categoryId: 'new' }],
      }
      return { command: `${curl} -X PATCH -d '${JSON.stringify({ context, revision, patch })}' "${url}"` }
    } },
    read,
  ])
  model.respond(script.respond)
  await navigateToChat(window)
  const turn = await sendAcceptanceMessage(window, 'File Release checklist in a new Releases category.')
  await waitForAcceptanceIdle(window, turn.conversationId)
  expect(script.issues).toEqual([])
  const final = script.requests.at(-1)!
  expect(capabilityResult(final, 0)).toContain('/conversation-categories/read')
  expect(capabilityResult(final, 0)).toMatch(/PATCH +\/api\/spaces\/[^/]+\/conversation-categories/)
  const written = JSON.parse(capabilityResult(final, 2))
  expect(written.success).toBe(true)
  const group = written.data.delta.edit.group
  expect(group.name).toBe('Releases')
  expect(JSON.parse(capabilityResult(final, 3)).data.byRow[chat.id].categoryId).toBe(group.id)
})

test('Halo API is a core capability with usable scoped credentials from the first turn', acceptance('chat.capabilities.halo-api-core'), async ({ model, window }, info) => {
  test.setTimeout(120000)
  const space = await seedManagedSpace(window, 'Core API workspace')
  const requests: ModelRequest[] = []
  const issues: string[] = []
  model.respond(request => {
    requests.push(request)
    const inspected = request.toolResults.find(item => item.id === 'inspect-core-api')
    if (!inspected) return replyWithModelTool(request, 'Bash', {
      command: 'if [ -n "$HALO_API_TOKEN" ] && [ -n "$HALO_API_URL" ]; then printf api-ready; else printf api-absent; fi',
    }, 'inspect-core-api', issues)
    const guide = request.toolResults.find(item => item.id === 'read-api-guide')
    if (!guide) return replyWithModelTool(request, 'halo_api_ref', { group: 'workspace' }, 'read-api-guide', issues)
    const read = request.toolResults.find(item => item.id === 'use-core-api')
    if (!read) return replyWithModelTool(request, 'Bash', {
      command: 'curl --fail --silent --show-error -H "Authorization: Bearer $HALO_API_TOKEN" "$HALO_API_URL/api/spaces"',
    }, 'use-core-api', issues)
    return { text: 'The core Halo API returned the workspace list.' }
  })
  await navigateToChat(window)
  await assertAutomaticCapabilities(window)
  const turn = await sendAcceptanceMessage(window, 'Use Halo API to list my workspaces.')
  await expect(window.locator('.message-assistant').last()).toContainText('The core Halo API returned the workspace list.')
  await waitForAcceptanceIdle(window, turn.conversationId)
  expect(issues).toEqual([])
  expect(requests[0].tools.some(name => name.endsWith('__halo_api_ref'))).toBe(true)
  expect(requests.at(-1)!.toolResults.find(item => item.id === 'inspect-core-api')?.text).toContain('api-ready')
  expect(requests.at(-1)!.toolResults.find(item => item.id === 'read-api-guide')?.text).toContain('/api/spaces')
  const listed = JSON.parse(requests.at(-1)!.toolResults.find(item => item.id === 'use-core-api')!.text)
  expect(listed).toMatchObject({ success: true, data: expect.arrayContaining([expect.objectContaining({ id: space.id, name: space.name })]) })
  expect(model.exchanges.flatMap(exchange => exchange.reply?.tools ?? []).some(tool => tool.name.endsWith('__request_toolset'))).toBe(false)
  await info.attach('core-api-turn', { body: JSON.stringify({ turn, requests }, null, 2), contentType: 'application/json' })
})
