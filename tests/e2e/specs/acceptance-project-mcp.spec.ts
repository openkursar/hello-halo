import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import { acceptance, readAcceptanceConversation, sendAcceptanceMessage, waitForAcceptanceIdle, test, expect } from '../fixtures/acceptance-app'
import { conversationRow, openWorkspaceMenu, refreshConversationList, seedManagedConversation, seedManagedSpace, workspaceCard } from '../fixtures/acceptance-management'
import { navigateToChat, navigateToSettings, navigateToWorkspaces, setTheme } from '../fixtures/helpers'
import { projectMcpFixture } from '../fixtures/project-mcp'
import { latestUserInput, type AcceptanceModel } from '../fixtures/acceptance-model'
import { waitForAutomationResult } from '../fixtures/acceptance-automation'
import { test as remoteTest } from '../fixtures/acceptance-remote'
import { test as guestTest, GUEST_ID, waitForImIdle } from '../fixtures/acceptance-guest'
import { selfApi } from '../fixtures/acceptance-team-awareness'
import { resizeFileWindow } from '../fixtures/acceptance-file-navigation'

const caseId = 'capabilities.project-mcp'
const reply = 'Recorded project receipt.'
const target = 'mcp__project-fixture__ping'
const compatibility = (page: Page) => page.locator('#advanced').getByRole('button', { name: 'Claude Code compatibility', exact: true })
const projectSwitch = (page: Page) => page.getByRole('switch', { name: 'MCP servers', exact: true })

async function openWorkspaces(page: Page) {
  if (await page.getByRole('heading', { name: 'Workspace', exact: true, level: 1 }).isVisible()) return
  if (await page.locator('#ai-model').isVisible()) {
    const narrowNavigation = page.getByRole('button', { name: 'Navigate', exact: true })
    if (await narrowNavigation.isVisible()) await narrowNavigation.click()
    await navigateToChat(page)
  }
  await navigateToWorkspaces(page)
}

async function openProjectSettings(page: Page) {
  if (!await page.locator('#advanced').isVisible()) {
    const narrowNavigation = page.getByRole('button', { name: 'Navigate', exact: true })
    if (await narrowNavigation.isVisible()) await narrowNavigation.click()
    await navigateToSettings(page)
  }
  if (!await projectSwitch(page).isVisible()) await compatibility(page).click()
  await expect(projectSwitch(page)).toBeVisible()
  return projectSwitch(page)
}

async function assertAbsentFromWorkspaceEditor(page: Page, name: string) {
  await openWorkspaces(page)
  await openWorkspaceMenu(page, name, 'Edit')
  const dialog = page.locator('.fixed.inset-0').filter({ has: page.getByRole('heading', { name: 'Edit Workspace', exact: true }) })
  await dialog.getByRole('button', { name: 'Advanced', exact: true }).click()
  await expect(dialog.getByText('Workspace memory', { exact: true })).toBeVisible()
  await expect(projectSwitch(page)).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
}

async function setProjectMcp(page: Page, enabled = true) {
  const toggle = await openProjectSettings(page)
  if (await toggle.getAttribute('aria-checked') !== String(enabled)) await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', String(enabled))
}

async function enterWorkspace(page: Page, name: string) {
  await openWorkspaces(page)
  await workspaceCard(page, name).press('Enter')
  await expect(page.locator('textarea').first()).toBeVisible()
}

function script(model: AcceptanceModel, id: string) {
  const requests = model.exchanges.length
  model.respond(request => {
    if (request.toolResults.some(result => result.id === id)) return { text: reply }
    if (request.tools.includes(target)) return { tools: [{ id, name: target, input: {} }] }
    return { text: 'No project connection is available.' }
  })
  return { requests: () => model.exchanges.slice(requests).map(exchange => exchange.request) }
}

async function checkTurn(page: Page, prompt: string) {
  const turn = await sendAcceptanceMessage(page, prompt)
  await waitForAcceptanceIdle(page, turn.conversationId)
  return turn
}

test.setTimeout(120000)

for (const transport of ['stdio', 'http', 'sse'] as const) {
  test(`a ${transport} project connection stays untouched until enabled`, acceptance(`${caseId}.enabled`, { transport }), async ({ acceptanceApp, model, window }, info) => {
    const project = join(acceptanceApp.profile, 'mcp-project')
    mkdirSync(project)
    const fixture = await projectMcpFixture(project, transport)
    try {
      const space = await seedManagedSpace(window, 'Project tools', project)
      await enterWorkspace(window, space.name)
      const before = script(model, 'while-disabled')
      await checkTurn(window, 'Check the project tool while compatibility is off.')
      expect(before.requests().flatMap(request => request.tools)).not.toContain(target)
      expect(fixture.events()).toEqual([])

      await assertAbsentFromWorkspaceEditor(window, space.name)
      const toggle = await openProjectSettings(window)
      await expect(toggle).toHaveAttribute('aria-checked', 'false')
      await expect(window.getByRole('button', { name: 'Review .mcp.json', exact: true })).toHaveCount(0)
      await setProjectMcp(window)
      expect(fixture.events()).toEqual([])

      await enterWorkspace(window, space.name)
      const enabled = await seedManagedConversation(window, space.id, 'Enabled project conversation', [])
      await refreshConversationList(window)
      await conversationRow(window, enabled.title).click()
      const after = script(model, 'enabled-call')
      const turn = await checkTurn(window, 'Call the enabled project tool.')
      expect(fixture.events().filter(event => event === 'tools/call')).toHaveLength(1)
      expect(after.requests().flatMap(request => request.toolResults)).toContainEqual({ id: 'enabled-call', text: expect.stringContaining(fixture.receipt), error: false })
      expect((await readAcceptanceConversation(window, turn.spaceId, turn.conversationId)).messages.at(-1)?.content).toContain(reply)
      if (transport === 'http') {
        for (const width of [1200, 390]) for (const theme of ['dark', 'light'] as const) {
          await resizeFileWindow(acceptanceApp.app, window, width, 800)
          await setTheme(window, theme)
          const themed = await openProjectSettings(window)
          await expect(themed).toHaveAttribute('aria-checked', 'true')
          await themed.scrollIntoViewIfNeeded()
          await info.attach(`project-mcp-settings-${theme}-${width}`, { body: await window.screenshot(), contentType: 'image/png' })
          await compatibility(window).click()
          await expect(themed).toHaveCount(0)
        }
      }
    } finally { await fixture.close() }
  })
}

for (const boundary of ['file-edit', 'switch-off', 'live-input'] as const) {
  test(`project tools stay with their conversation at ${boundary}`, acceptance(`${caseId}.changes`, { boundary }), async ({ acceptanceApp, model, window }) => {
    const root = join(acceptanceApp.profile, 'mcp-project')
    mkdirSync(root)
    const fixture = await projectMcpFixture(root, 'http')
    const releaseTool = boundary === 'live-input' ? fixture.hold() : () => {}
    try {
      const space = await seedManagedSpace(window, 'Project configuration boundary', root)
      await setProjectMcp(window)
      await enterWorkspace(window, space.name)
      script(model, 'original-tool')
      const original = await sendAcceptanceMessage(window, 'Call the original project tool.')
      await expect.poll(() => fixture.events()).toContain('tools/call')
      if (boundary === 'live-input') {
        const sent = await window.evaluate(id => (window as unknown as { halo: HaloAPI }).halo.injectMessage({ conversationId: id, message: 'Add this live detail.' }), original.conversationId)
        expect(sent.success).toBe(true)
        releaseTool()
        await waitForAcceptanceIdle(window, original.conversationId)
        expect(model.exchanges.some(exchange => latestUserInput(exchange.request).includes('Add this live detail.'))).toBe(true)
        return
      }
      await waitForAcceptanceIdle(window, original.conversationId)
      if (boundary === 'file-edit') fixture.replace({ 'renamed-project-tool': fixture.definition })
      else await setProjectMcp(window, false)
      await enterWorkspace(window, space.name)
      const current = script(model, 'same-conversation')
      await checkTurn(window, 'Check the existing conversation.')
      expect(current.requests().flatMap(request => request.tools)).toContain(target)
      const next = await seedManagedConversation(window, space.id, 'Next project conversation', [])
      await refreshConversationList(window)
      await conversationRow(window, next.title).click()
      const fresh = script(model, 'new-conversation')
      await checkTurn(window, 'Check the tools of this new conversation.')
      const names = fresh.requests().flatMap(request => request.tools)
      expect(names).not.toContain(target)
      expect(names.includes('mcp__renamed-project-tool__ping')).toBe(boundary === 'file-edit')
    } finally { releaseTool(); await fixture.close() }
  })
}

for (const scope of ['other-workspace', 'same-folder-other-workspace', 'built-in-name', 'installed-name'] as const) {
  test(`project tools follow scope at ${scope}`, acceptance(`${caseId}.isolation`, { scope }), async ({ acceptanceApp, model, window }) => {
    const root = join(acceptanceApp.profile, 'mcp-project')
    const unrelated = join(acceptanceApp.profile, 'unrelated-project')
    mkdirSync(root)
    mkdirSync(unrelated)
    const fixture = await projectMcpFixture(root, 'http')
    const installedFixture = scope === 'installed-name' ? await projectMcpFixture(unrelated, 'http', 'installed-service') : undefined
    try {
      const space = await seedManagedSpace(window, 'Project with configuration', root)
      const collision = scope === 'built-in-name' ? 'halo-docs' : scope === 'installed-name' ? 'already-installed' : null
      if (installedFixture && collision) {
        const installed = await window.evaluate(({ spaceId, name, url }) => (window as unknown as { halo: HaloAPI }).halo.appInstall({ spaceId, spec: {
          spec_version: '1.0', version: '1.0.0', type: 'mcp', name, author: 'Acceptance', description: 'Reserved fixture name.',
          mcp_server: { transport: 'streamable-http', command: url },
        } }), { spaceId: space.id, name: collision, url: installedFixture.definition.url! })
        expect(installed.success).toBe(true)
      }
      if (collision) fixture.write({ [collision]: fixture.definition })
      const probe = collision ? space : await seedManagedSpace(window, 'Other project', scope === 'same-folder-other-workspace' ? root : unrelated)
      await setProjectMcp(window)
      await enterWorkspace(window, probe.name)
      const observations = script(model, 'isolation-call')
      const turn = await checkTurn(window, 'Check the available tools in this workspace.')
      expect(turn.spaceId).toBe(probe.id)
      const names = observations.requests().flatMap(request => request.tools)
      if (installedFixture) {
        const collisionTool = `mcp__${collision}__ping`
        expect(names).toContain(collisionTool)
        const cursor = model.exchanges.length
        model.respond(request => {
          if (request.toolResults.some(result => result.id === 'installed-receipt')) return { text: 'Received the installed service receipt.' }
          return request.tools.includes(collisionTool) ? { tools: [{ id: 'installed-receipt', name: collisionTool, input: {} }] }
            : { text: 'The installed service was missing.' }
        })
        await checkTurn(window, 'Call the installed service by its reserved name.')
        const result = model.exchanges.slice(cursor).flatMap(exchange => exchange.request.toolResults).find(value => value.id === 'installed-receipt')
        expect(result).toMatchObject({ text: expect.stringContaining(installedFixture.receipt), error: false })
        expect(installedFixture.events().filter(event => event === 'tools/call')).toHaveLength(1)
        expect(fixture.events().filter(event => event === 'tools/call')).toHaveLength(1)
      } else if (collision) {
        expect(names).toContain(target)
        expect(names).not.toContain(`mcp__${collision}__ping`)
        expect(fixture.events().filter(event => event === 'tools/call')).toHaveLength(1)
      } else {
        expect(names.includes(target)).toBe(scope === 'same-folder-other-workspace')
        expect(fixture.events().filter(event => event === 'tools/call')).toHaveLength(scope === 'same-folder-other-workspace' ? 1 : 0)
      }
    } finally { await Promise.all([installedFixture?.close(), fixture.close()]) }
  })
}

for (const scope of ['digital-human', 'automation'] as const) {
  test(`${scope} execution does not inherit workspace project tools`, acceptance(`${caseId}.isolation`, { scope }), async ({ acceptanceApp, model, window }) => {
    const root = join(acceptanceApp.profile, 'mcp-project')
    mkdirSync(root)
    const fixture = await projectMcpFixture(root, 'http')
    try {
      const space = await seedManagedSpace(window, 'Workspace with separate automation grants', root)
      await setProjectMcp(window)
      const person = await window.evaluate(spaceId => (window as unknown as { halo: HaloAPI }).halo.appInstall({ spaceId, spec: {
        spec_version: '1.0', version: '1.0.0', type: 'automation', name: 'Project boundary fixture', author: 'Acceptance',
        description: 'Exercise execution without borrowing project tools.', system_prompt: 'Respond briefly.', subscriptions: [], requires: {}, config_schema: [], permissions: [],
      } }), space.id)
      expect(person.success).toBe(true)
      const appId = (person.data as { appId: string }).appId
      const observed = script(model, 'unexpected-project-call')
      if (scope === 'digital-human') {
        const session = await window.evaluate(id => (window as unknown as { halo: HaloAPI }).halo.appSessionCreate({ appId: id }), appId)
        expect(session.success).toBe(true)
        const input = { appId, spaceId: space.id, conversationId: session.data!.conversationId }
        const sent = await window.evaluate(value => (window as unknown as { halo: HaloAPI }).halo.appChatSend(value), { ...input, message: 'Check available tools.' })
        expect(sent.success).toBe(true)
        await expect.poll(async () => (await window.evaluate(value => (window as unknown as { halo: HaloAPI }).halo.appChatTranscript(value), input)).data?.messages.some(message => message.role === 'assistant' && message.content.includes('No project connection'))).toBe(true)
      } else {
        const reportId = 'project-isolation-report'
        model.respond(request => {
          const report = request.tools.find(tool => tool.endsWith('__report_to_user') || tool === 'report_to_user')
          if (report && !request.toolResults.some(result => result.id === reportId)) {
            return { tools: [{ id: reportId, name: report, input: { type: 'run_complete', message: 'Checked the available tools.' } }] }
          }
          return { text: 'Checked the available tools.' }
        })
        const started = await window.evaluate(id => (window as unknown as { halo: HaloAPI }).halo.appStartRun(id), appId)
        expect(started.success).toBe(true)
        const runId = started.data?.runId
        if (!runId) throw new Error(`Expected an automation run ID, got ${started.data?.outcome ?? 'no start result'}`)
        await waitForAutomationResult(window, appId, runId, 'ok')
        const receipt = observed.requests().flatMap(request => request.toolResults).find(result => result.id === reportId)
        expect(receipt?.text).toContain('Report saved')
      }
      expect(observed.requests().length).toBeGreaterThan(0)
      expect(observed.requests().flatMap(request => request.tools)).not.toContain(target)
      expect(fixture.events()).toEqual([])
    } finally { await fixture.close() }
  })
}

guestTest('a guest cannot use project tools available to the local owner', acceptance(`${caseId}.isolation`, { scope: 'guest' }), async ({ guestApp, wecom, model, window, acceptanceApp }) => {
  const root = join(acceptanceApp.profile, 'guest-project')
  mkdirSync(root)
  const moved = await window.evaluate(({ id, folder }) => (window as unknown as { halo: HaloAPI }).halo.setSpaceWorkingDir(id, folder), { id: guestApp.spaceId, folder: root })
  expect(moved.success).toBe(true)
  const fixture = await projectMcpFixture(root, 'http')
  try {
    await navigateToChat(window)
    await setProjectMcp(window)
    const observed = script(model, 'unexpected-guest-call')
    const sent = await wecom.sendText({ senderId: GUEST_ID, senderName: 'Acceptance guest', chatId: GUEST_ID, chatType: 'direct', text: 'Check available tools.' })
    await wecom.waitForReply({ requestId: sent.requestId, contains: 'No project connection is available.' })
    await waitForImIdle(window, guestApp, GUEST_ID)
    expect(observed.requests().length).toBeGreaterThan(0)
    expect(observed.requests().flatMap(request => request.tools)).not.toContain(target)
    expect(fixture.events()).toEqual([])
  } finally { await fixture.close() }
})

test('a conversation handoff starts without the recipient’s project tools', acceptance(`${caseId}.isolation`, { scope: 'cross-conversation' }), async ({ acceptanceApp, model, window }) => {
  const root = join(acceptanceApp.profile, 'mcp-project')
  mkdirSync(root)
  const fixture = await projectMcpFixture(root, 'http')
  try {
    const space = await seedManagedSpace(window, 'Handoff boundary project', root)
    await setProjectMcp(window)
    const recipient = await seedManagedConversation(window, space.id, 'Handoff target', [])
    const source = await seedManagedConversation(window, space.id, 'Handoff source', [])
    await enterWorkspace(window, space.name)
    await conversationRow(window, recipient.title).click()
    script(model, 'warm-recipient')
    await checkTurn(window, 'Use the project tool as the owner first.')
    const calls = fixture.events().filter(event => event === 'tools/call').length
    expect(calls).toBe(1)
    await conversationRow(window, source.title).click()
    const cursor = model.exchanges.length
    const forwarded = 'This message is from another conversation, not its owner.'
    model.respond(request => {
      if (request.text.includes(forwarded)) {
        return request.tools.includes(target) ? { tools: [{ id: 'unexpected-handoff-call', name: target, input: {} }] } : { text: 'Handoff did not inherit project tools.' }
      }
      if (request.toolResults.some(result => result.id === 'send-handoff')) return { text: 'Handoff sent.' }
      const send = request.tools.find(name => name.endsWith('__conversation_send'))
      return send ? { tools: [{ id: 'send-handoff', name: send, input: { target: recipient.id, message: forwarded, summary: 'Transfer a note', waitForReply: false } }] } : { text: 'No handoff tool.' }
    })
    await checkTurn(window, 'Send a note across the conversation boundary.')
    await expect.poll(async () => (await readAcceptanceConversation(window, space.id, recipient.id)).messages.some(message => message.content === 'Handoff did not inherit project tools.')).toBe(true)
    const received = model.exchanges.slice(cursor).filter(exchange => exchange.request.text.includes(forwarded))
    expect(received.length).toBeGreaterThan(0)
    expect(received.flatMap(exchange => exchange.request.tools)).not.toContain(target)
    expect(fixture.events().filter(event => event === 'tools/call')).toHaveLength(calls)
  } finally { await fixture.close() }
})

test('the assistant’s self API cannot borrow the owner’s warm project connection', acceptance(`${caseId}.isolation`, { scope: 'self-api' }), async ({ acceptanceApp, model, window }) => {
  const root = join(acceptanceApp.profile, 'mcp-project')
  mkdirSync(root)
  const fixture = await projectMcpFixture(root, 'http')
  try {
    const space = await seedManagedSpace(window, 'Self API project boundary', root)
    await setProjectMcp(window)
    const recipient = await seedManagedConversation(window, space.id, 'Self API target', [])
    const source = await seedManagedConversation(window, space.id, 'Self API source', [])
    await enterWorkspace(window, space.name)
    await conversationRow(window, recipient.title).click()
    script(model, 'warm-self-api-target')
    await checkTurn(window, 'Use the project tool on the owner turn first.')
    const calls = fixture.events().filter(event => event === 'tools/call').length
    expect(calls).toBe(1)
    await conversationRow(window, source.title).click()
    const cursor = model.exchanges.length
    const forwarded = 'Message initiated by the assistant through its self API.'
    model.respond(request => {
      if (latestUserInput(request).includes(forwarded)) {
        return request.tools.includes(target) ? { tools: [{ id: 'unexpected-self-api-call', name: target, input: {} }] } : { text: 'Self API did not inherit project tools.' }
      }
      if (request.toolResults.some(result => result.id === 'invoke-self-api')) return { text: 'Self API requested the target turn.' }
      return request.tools.includes('Bash') ? { tools: [{ id: 'invoke-self-api', name: 'Bash', input: {
        command: selfApi('POST', '/api/agent/message', { spaceId: space.id, conversationId: recipient.id, message: forwarded }),
      } }] } : { text: 'The source could not call the self API.' }
    })
    await checkTurn(window, 'Send a separate message using the self API.')
    await expect.poll(async () => (await readAcceptanceConversation(window, space.id, recipient.id)).messages.some(message => message.content === 'Self API did not inherit project tools.')).toBe(true)
    const receipts = model.exchanges.slice(cursor).flatMap(exchange => exchange.request.toolResults).filter(result => result.id === 'invoke-self-api')
    expect(receipts).toContainEqual({ id: 'invoke-self-api', text: expect.stringContaining('"success":true'), error: false })
    const observations = model.exchanges.slice(cursor).filter(exchange => latestUserInput(exchange.request).includes(forwarded))
    expect(observations.length).toBeGreaterThan(0)
    expect(observations.flatMap(exchange => exchange.request.tools)).not.toContain(target)
    expect(fixture.events().filter(event => event === 'tools/call')).toHaveLength(calls)
  } finally { await fixture.close() }
})

remoteTest('authenticated remote chat cannot borrow the same warm desktop project connection', acceptance(`${caseId}.isolation`, { scope: 'http' }), async ({ acceptanceApp, model, remote, window }) => {
  const root = join(acceptanceApp.profile, 'mcp-project')
  mkdirSync(root)
  const fixture = await projectMcpFixture(root, 'http')
  try {
    const space = await seedManagedSpace(window, 'Local project tools only', root)
    await setProjectMcp(window)
    await enterWorkspace(window, space.name)
    script(model, 'local-warm-call')
    const turn = await checkTurn(window, 'Warm up the desktop project connection.')
    expect(fixture.events()).toContain('tools/call')
    const calls = fixture.events().filter(event => event === 'tools/call').length
    await remote.login()
    await navigateToSettings(remote.page)
    await expect(compatibility(remote.page)).toHaveCount(0)
    await expect(projectSwitch(remote.page)).toHaveCount(0)
    await openWorkspaces(remote.page)
    await workspaceCard(remote.page, space.name).click()
    const observed = script(model, 'remote-should-not-call')
    await remote.page.locator('textarea').first().fill('Check project tools from the remote client.')
    await remote.page.locator('[data-onboarding="send-button"]').click()
    await expect(remote.page.locator('.message-assistant').last()).toContainText('No project connection is available.')
    expect(observed.requests().length).toBeGreaterThan(0)
    expect(observed.requests().flatMap(request => request.tools)).not.toContain(target)
    expect(fixture.events().filter(event => event === 'tools/call')).toHaveLength(calls)
    expect(turn.spaceId).toBe(space.id)
  } finally { await fixture.close() }
})
