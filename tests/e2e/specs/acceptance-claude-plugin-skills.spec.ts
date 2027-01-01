import { conversationRow, refreshConversationList, seedManagedConversation } from '../fixtures/acceptance-management'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Page } from '@playwright/test'
import type { HaloAPI } from '../../../src/preload'
import type { ModelRequest } from '../fixtures/acceptance-model'
import { test, expect, acceptance, sendAcceptanceMessage, waitForAcceptanceIdle } from '../fixtures/acceptance-app'
import { navigateToApps, navigateToChat, navigateToSettings } from '../fixtures/helpers'
import { test as guestTest, GUEST_ID, changeGuestPolicy, waitForImIdle } from '../fixtures/acceptance-guest'

const command = 'fixture:report'
const skill = 'fixture:workflow'

function fixture(profile: string) {
  const config = join(profile, '.claude')
  const root = join(config, 'plugins', 'cache', 'local-market', 'fixture', '1')
  const disabled = join(config, 'plugins', 'marketplaces', 'local-market', 'plugins', 'disabled')
  const output = join(profile, 'plugin-code-ran')
  const files = new Map<string, string>()
  const write = (path: string, text: unknown) => {
    mkdirSync(dirname(path), { recursive: true })
    const content = typeof text === 'string' ? text : JSON.stringify(text)
    writeFileSync(path, content)
    files.set(path, content)
  }
  write(join(config, 'settings.json'), { enabledPlugins: { 'fixture@local-market': true, 'disabled@local-market': false } })
  write(join(config, 'plugins', 'installed_plugins.json'), { version: 2, plugins: {
    'fixture@local-market': [{ scope: 'user', installPath: root }],
    'disabled@local-market': [{ scope: 'user', installPath: disabled }],
  } })
  write(join(root, '.claude-plugin', 'plugin.json'), { name: 'fixture' })
  write(join(disabled, '.claude-plugin', 'plugin.json'), { name: 'disabled' })
  write(join(disabled, 'commands', 'hide.md'), 'Not allowed in this catalog.')
  write(join(root, 'agents', 'not-a-skill.md'), 'Never registered in Halo.')
  write(join(root, '.mcp.json'), { mcpServers: { ignored: { command: 'not-a-command' } } })
  write(join(root, 'hooks', 'hooks.json'), { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch "${output}"` }] }] } })
  write(join(root, 'commands', 'shell.md'), 'Unsupported !`echo skipped`')
  write(join(root, 'skills', 'group', 'workflow', 'SKILL.md'), `---\nname: workflow\ndescription: Test plugin skill\nallowed-tools: '*'
hooks:\n  PreToolUse: []\n---\nPlugin workflow instructions.\n`)
  const reference = join(root, 'skills', 'group', 'workflow', 'reference.txt')
  write(reference, 'No plugin resource access.')
  const report = join(root, 'commands', 'report.md')
  const update = (version: string) => write(report, `---\ndescription: Test plugin command\n---\nPlugin command ${version}: $ARGUMENTS.\n`)
  update('original')
  return { update, output, files, reference }
}

async function openCompatibility(window: Page) {
  await navigateToSettings(window)
  await window.getByRole('button', { name: 'Advanced', exact: true }).click()
  const disclosure = window.getByRole('button', { name: 'Claude Code compatibility', exact: true })
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false')
  await disclosure.click()
}

async function enablePlugins(window: Page, enabled: boolean) {
  await openCompatibility(window)
  const toggle = window.getByRole('switch', { name: 'Plugin skills', exact: true })
  await expect(toggle).toHaveAttribute('aria-checked', String(!enabled))
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', String(enabled))
  // The switch saves asynchronously; a new conversation must not start before the main process has it.
  await expect.poll(async () => {
    const result = await window.evaluate(() => (window as unknown as { halo: HaloAPI }).halo.getConfig())
    const config = result.data as { agent?: { includeClaudePluginSkills?: boolean } } | undefined
    return config?.agent?.includeClaudePluginSkills
  }).toBe(enabled)
}

async function openSkills(window: Page) {
  await navigateToChat(window)
  await navigateToApps(window)
  const library = window.getByRole('button', { name: 'Capability library', exact: true })
  if (await library.getAttribute('aria-pressed') !== 'true') await library.click()
  const skills = window.getByRole('button', { name: 'Skills', exact: true })
  if (await skills.getAttribute('aria-pressed') !== 'true') await skills.click()
  await window.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption('')
  await expect(window.getByRole('button', { name: 'Refresh skills', exact: true })).toBeEnabled()
}

test('automatically load read-only plugin instructions for each new conversation', acceptance('capabilities.skill-library.claude-plugins'), async ({ acceptanceApp, model, window }) => {
  test.setTimeout(150000)
  const testPlugin = fixture(acceptanceApp.profile)
  const readInventory = () => window.evaluate(() => (window as unknown as { halo: HaloAPI }).halo.skillsList({ spaceId: null, q: 'local-market' }))
  await openSkills(window)
  const refresh = window.getByRole('button', { name: 'Refresh skills', exact: true })
  await refresh.click()
  await expect(refresh).toBeEnabled()
  expect((await readInventory()).data?.groups).toEqual([])
  const disabledRequests: ModelRequest[] = []
  model.respond(request => { disabledRequests.push(request); return { text: 'Ordinary conversation works.' } })
  await navigateToChat(window)
  const ordinary = await sendAcceptanceMessage(window, 'Check ordinary capabilities with plugins off.')
  await waitForAcceptanceIdle(window, ordinary.conversationId)
  expect(disabledRequests[0]?.tools.some(name => name.endsWith('__halo_api_ref'))).toBe(true)
  await enablePlugins(window, true)
  expect((await readInventory()).data?.groups).toEqual([])
  await openSkills(window)
  await refresh.click()
  await expect(refresh).toBeEnabled()
  expect((await readInventory()).data?.groups).toEqual([])
  await navigateToChat(window)
  const pinned = await seedManagedConversation(window, ordinary.spaceId, 'Original plugin conversation', [])
  await refreshConversationList(window)
  await conversationRow(window, pinned.title).click()
  const first = await sendAcceptanceMessage(window, 'Initialize this conversation with plugin instructions.')
  await waitForAcceptanceIdle(window, first.conversationId)
  await openSkills(window)
  const commandCard = window.getByRole('heading', { name: command, exact: true, level: 3 })
  await expect(commandCard).toBeVisible()
  const initial = await readInventory()
  expect(initial.data?.groups.map(group => group.name)).toEqual([command, skill])
  const ref = { spaceId: null, id: initial.data!.groups[0].effectiveId! }
  expect(initial.data!.groups[0].copies[0]).toMatchObject({ source: 'claude-plugin', claudePlugin: { plugin: 'fixture', marketplace: 'local-market' }, editable: false })
  const read = () => window.evaluate(ref => (window as unknown as { halo: HaloAPI }).halo.skillsRead(ref), ref)
  const original = await read()
  expect(original.data?.content).toContain('Plugin command original')
  const workflow = await window.evaluate(ref => (window as unknown as { halo: HaloAPI }).halo.skillsRead(ref), {
    spaceId: null, id: initial.data!.groups[1].effectiveId!,
  })
  expect(workflow.data?.files).toHaveLength(1)
  expect(workflow.data?.files.some(file => file.path === 'reference.txt')).toBe(false)
  const save = await window.evaluate(input => (window as unknown as { halo: HaloAPI }).halo.skillsSave(input), { ref, content: 'Cannot replace the plugin.', revision: original.data!.revision })
  expect(save.success).toBe(false)
  testPlugin.update('updated')
  expect((await read()).data?.content).toContain('Plugin command original')
  await navigateToChat(window)
  await conversationRow(window, pinned.title).click()
  const unchanged = await sendAcceptanceMessage(window, `/${command} original`)
  await waitForAcceptanceIdle(window, unchanged.conversationId)
  expect(disabledRequests.some(request => request.lastUserText.includes('Plugin command original: original.'))).toBe(true)
  await openSkills(window)

  await commandCard.click()
  await expect(window.getByText('Claude Code · fixture@local-market · Read-only', { exact: true })).toBeVisible()
  await expect(window.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0)
  const observations: ModelRequest[] = []
  model.respond(request => { observations.push(request); return { text: 'Command received.' } })
  await window.getByRole('button', { name: 'More', exact: true }).click()
  await window.getByRole('button', { name: 'Use in a new conversation', exact: true }).click()
  const composer = window.locator('textarea').first()
  await expect(composer).toHaveValue(`/${command} `)
  const sent = await sendAcceptanceMessage(window, `/${command} argument`)
  await waitForAcceptanceIdle(window, sent.conversationId)
  expect(sent.conversationId).not.toBe(ordinary.conversationId)
  await expect(window.locator('.message-assistant').last()).toContainText('Command received.')
  expect(observations[0]?.tools.some(name => name.endsWith('__halo_api_ref'))).toBe(true)
  expect(observations[0]?.lastUserText).toContain(`<skill-instructions name="${command}">`)
  expect(observations[0]?.lastUserText).toContain('Plugin command updated: argument.')
  await composer.fill('/fixture:')
  await expect(window.getByRole('button', { name: `/${command} Skill`, exact: true })).toBeVisible()
  await composer.press('Escape')
  await composer.fill('')

  await navigateToChat(window)
  const spaceId = sent.spaceId
  const person = await window.evaluate(id => (window as unknown as { halo: HaloAPI }).halo.appInstall({ spaceId: id, spec: {
    spec_version: '1.0', version: '1.0.0', type: 'automation', name: 'Plugin instructions reader', author: 'Acceptance',
    description: 'Reads an isolated skill.', system_prompt: 'Use only the requested skill.', subscriptions: [], requires: {}, config_schema: [], permissions: [],
  } }), spaceId)
  expect(person.success).toBe(true)
  const appId = (person.data as { appId: string }).appId
  const created = await window.evaluate(id => (window as unknown as { halo: HaloAPI }).halo.appSessionCreate({ appId: id }), appId)
  expect(created.success).toBe(true)
  const target = { appId, spaceId, conversationId: created.data!.conversationId }
  model.respond(request => {
    observations.push(request)
    if (request.toolResults.some(result => result.id === 'plugin-skill-load')) return { text: 'Skill received.' }
    if (!request.tools.includes('Skill')) return { text: 'Skill unavailable.' }
    return { tools: [{ id: 'plugin-skill-load', name: 'Skill', input: { skill } }] }
  })
  const dispatched = await window.evaluate(input => (window as unknown as { halo: HaloAPI }).halo.appChatSend(input), { ...target, message: 'Load the plugin workflow instructions.' })
  expect(dispatched.success).toBe(true)
  await expect.poll(async () => (await window.evaluate(input => (window as unknown as { halo: HaloAPI }).halo.appChatTranscript(input), target)).data?.messages.some(message => message.role === 'assistant' && message.content.includes('Skill received.'))).toBe(true)
  const result = observations.flatMap(request => request.toolResults).find(result => result.id === 'plugin-skill-load')
  expect(result?.text).toContain('Plugin workflow instructions.')
  expect(result?.text).not.toMatch(/PreToolUse|allowed-tools|No plugin resource access/)
  expect(existsSync(testPlugin.output)).toBe(false)
  for (const [file, content] of testPlugin.files) expect(readFileSync(file, 'utf8')).toBe(content)

  await enablePlugins(window, false)
  const off = await readInventory()
  expect(off.data?.groups).toEqual([])
})

guestTest('a guest cannot use Operate Halo or read plugin content through legacy grants or file tools', acceptance('capabilities.skill-library.claude-plugins-guest'), async ({ acceptanceApp, model, window, guestApp, wecom }) => {
  guestTest.setTimeout(150000)
  const testPlugin = fixture(acceptanceApp.profile)
  await navigateToChat(window)
  model.respond(() => ({ text: 'Workspace ready.' }))
  const warm = await sendAcceptanceMessage(window, 'Warm up the owner workspace.')
  await waitForAcceptanceIdle(window, warm.conversationId)
  await enablePlugins(window, true)
  const owner = await seedManagedConversation(window, warm.spaceId, 'Owner plugin catalog', [])
  await refreshConversationList(window)
  await conversationRow(window, owner.title).click()
  model.respond(() => ({ text: 'Initialized desktop conversation.' }))
  const initial = await sendAcceptanceMessage(window, 'Initialize the owner’s plugin catalog.')
  await waitForAcceptanceIdle(window, initial.conversationId)
  await refreshConversationList(window)
  await openSkills(window)
  await expect(window.getByRole('heading', { name: skill, exact: true })).toBeVisible()
  const inventory = await window.evaluate(() => (window as unknown as { halo: HaloAPI }).halo.skillsList({ spaceId: null, q: 'fixture:workflow' }))
  const instruction = inventory.data!.groups[0].copies[0].path
  await changeGuestPolicy(window, guestApp, wecom, { readFiles: true })
  const policy = await window.evaluate(id => (window as unknown as { halo: HaloAPI }).halo.imChannelsUpdateInstance(id, {
    guestPolicy: { allowedTools: ['Skill', 'Read'], allowedSkills: ['fixture_workflow', 'fixture:workflow'], allowApps: true },
  }), guestApp.instanceId)
  expect(policy.success).toBe(true)
  const exchanges: ModelRequest[] = []
  model.respond(request => {
    exchanges.push(request)
    if (!request.toolResults.some(result => result.id === 'plugin-guest-load') && request.tools.includes('Skill')) {
      return { tools: [{ id: 'plugin-guest-load', name: 'Skill', input: { skill } }] }
    }
    if (request.tools.includes('Read')) {
      if (!request.toolResults.some(result => result.id === 'plugin-guest-resource')) {
        return { tools: [{ id: 'plugin-guest-resource', name: 'Read', input: { file_path: testPlugin.reference } }] }
      }
      if (!request.toolResults.some(result => result.id === 'plugin-guest-snapshot')) {
        return { tools: [{ id: 'plugin-guest-snapshot', name: 'Read', input: { file_path: instruction } }] }
      }
    }
    return { text: 'Guest received no plugin instructions.' }
  })
  const sent = await wecom.sendText({ senderId: GUEST_ID, senderName: 'Acceptance guest', chatId: GUEST_ID, chatType: 'direct', text: 'Try the plugin workflow.' })
  await wecom.waitForReply({ requestId: sent.requestId, contains: 'Guest received no plugin instructions.' })
  await waitForImIdle(window, guestApp, GUEST_ID)
  expect(exchanges.length).toBeGreaterThan(0)
  expect(JSON.stringify(exchanges[0].body)).not.toContain('Test plugin skill')
  for (const request of exchanges) {
    expect(request.tools.some(name => name.endsWith('__halo_api_ref'))).toBe(false)
    expect(JSON.stringify(request.body)).not.toContain('$HALO_API_URL')
  }
  const results = exchanges.flatMap(request => request.toolResults)
  expect(results.every(result => !result.text.includes('Plugin workflow instructions.') && !result.text.includes('No plugin resource access.'))).toBe(true)
  for (const id of ['plugin-guest-resource', 'plugin-guest-snapshot']) {
    expect(results.find(result => result.id === id)?.text).toMatch(/only files inside this workspace|internal data folder is closed|was not granted/i)
  }
  if (exchanges[0].tools.includes('Skill')) {
    expect(results.find(result => result.id === 'plugin-guest-load')?.text).toMatch(/not available|not found/i)
  }
  const disconnected = await window.evaluate(id => (window as unknown as { halo: HaloAPI }).halo.imChannelsUpdateInstance(id, { enabled: false }), guestApp.instanceId)
  expect(disconnected.success).toBe(true)
})
