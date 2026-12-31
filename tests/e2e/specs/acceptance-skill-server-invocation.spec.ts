import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import type { SkillInventory, SkillRef } from '../../../src/shared/types/skills'
import { shellQuote } from '../fixtures/acceptance-terminal'
import { skillMarkdown } from '../fixtures/acceptance-skills'
import { test, expect, type SkillServer } from '../fixtures/acceptance-skill-server'
import type { ModelRequest } from '../fixtures/acceptance-model'
import { replyWithModelTool } from '../fixtures/acceptance-tool-discovery'
import { ON_DEMAND_SCRIPTED_MODEL } from '../fixtures/acceptance-scripted-model'

interface Conversation {
  id: string
  messages: Array<{ role: string; content: string; error?: unknown }>
}

function binding(caseId: string) {
  return { annotation: { type: 'acceptance', description: JSON.stringify({ caseId, evidence: 'app-e2e', mode: 'scripted', variant: {} }) } }
}

async function openGlobalLibrary(page: Page) {
  await page.locator('nav').getByRole('button', { name: 'Digital Humans', exact: true }).click()
  await page.getByRole('button', { name: 'Capability library', exact: true }).click()
  await page.getByRole('button', { name: 'Skills', exact: true }).click()
  await page.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption('')
  await expect(page.getByRole('button', { name: 'Refresh skills', exact: true })).toBeEnabled()
}

function card(page: Page, name: string) {
  return page.locator('[role="button"]').filter({ has: page.getByRole('heading', { name, exact: true, level: 3 }) })
}

async function readConversation(server: SkillServer, spaceId: string, id: string) {
  return server.request<Conversation>(`/api/spaces/${spaceId}/conversations/${id}`)
}

async function sendThroughComposer(page: Page, text: string) {
  const composer = page.locator('textarea').first()
  await expect(composer).toBeVisible()
  await composer.fill(text)
  await composer.press('Enter')
}

test.use({ useScriptedModel: true, scriptedModel: ON_DEMAND_SCRIPTED_MODEL })
test.describe.configure({ retries: 0 })
test.setTimeout(120000)

test('use a recovered skill from the library and preserve its instructions and reply', binding('capabilities.skill-library-server.invoke'), async ({ skillServer: server }, info) => {
  const record = server.records.find(item => item.kind === 'active')!
  const paused = server.records.find(item => item.kind === 'paused')!
  const model = server.model!
  const requests: ModelRequest[] = []
  const answer = 'The recovered instructions reached the selected conversation.'
  model.respond(request => { requests.push(request); return { text: answer } })
  const home = await server.request<{ id: string }>('/api/spaces/halo')
  await openGlobalLibrary(server.page)
  await card(server.page, record.name).click()
  await expect(server.page.getByRole('heading', { name: record.name, level: 2, exact: true })).toBeVisible()
  await expect(server.page.getByText(record.body, { exact: true })).toBeVisible()
  await expect(server.page.getByText(/x-acceptance-metadata:|user-invocable:/)).toHaveCount(0)
  await server.page.getByRole('button', { name: 'Use', exact: true }).click()
  const composer = server.page.locator('textarea').first()
  await expect(composer).toHaveValue(`/${record.name} `)
  expect(model.exchanges).toHaveLength(0)
  const message = `/${record.name} sample-input`
  const sent = server.page.waitForRequest(request => new URL(request.url()).pathname === '/api/agent/message')
  await sendThroughComposer(server.page, message)
  const turn = (await sent).postDataJSON() as { spaceId: string; conversationId: string; message: string }
  expect(turn.spaceId).toBe(home.id)
  expect(turn.conversationId).toBeTruthy()
  await expect(server.page.locator('.message-assistant').last()).toContainText(answer)
  await expect.poll(() => requests.length).toBe(1)
  const block = requests[0].lastUserText.match(/<skill-instructions name="([^"]+)">\n([\s\S]*?)\n<\/skill-instructions>/)
  expect(block?.[1]).toBe(record.name)
  expect(block?.[2]).toContain(record.body)
  expect(block?.[2]).not.toContain('x-acceptance-metadata')
  expect(requests[0].text).not.toContain(paused.body)
  const catalog = JSON.stringify(requests[0].body.system ?? requests[0].messages.filter(item => item.role === 'system'))
  expect(catalog).not.toContain(paused.name)
  await expect.poll(async () => (await readConversation(server, turn.spaceId, turn.conversationId)).messages.some(item => item.role === 'assistant' && item.content === answer && !item.error)).toBe(true)
  const saved = await readConversation(server, turn.spaceId, turn.conversationId)
  expect(saved.messages.filter(item => item.role === 'user').map(item => item.content)).toEqual([message])
  expect(readFileSync(record.destination, 'utf8')).toBe(record.spec.skill_files!['SKILL.md'])
  await server.restart()
  expect((await readConversation(server, turn.spaceId, turn.conversationId)).messages).toEqual(saved.messages)
  expect((await server.list()).groups.find(item => item.name === paused.name)?.effectiveId).toBeUndefined()
  expect(model.exchanges).toHaveLength(1)
  await info.attach('recovered-skill-invocation', { body: JSON.stringify({ source: record.destination, request: requests[0], saved }, null, 2), contentType: 'application/json' })
})

function skillCommand(action: 'list' | 'set-enabled', body: object) {
  return { command: `curl -fsS "$HALO_API_URL/api/skills/${action}" -H "Authorization: Bearer $HALO_API_TOKEN" -H 'Content-Type: application/json' -d ${shellQuote(JSON.stringify(body))}` }
}

test('the owner can inspect a skill file and disable the same copy through Operate Halo', binding('capabilities.skill-library-server.manage'), async ({ skillServer: server }, info) => {
  const active = server.records.find(item => item.kind === 'active')!
  const model = server.model!
  const requests: ModelRequest[] = []
  let reference: SkillRef | undefined
  const issues: string[] = []
  const answer = 'The selected skill is disabled; its files were kept.'
  model.respond(request => {
    requests.push(request)
    const result = (id: string) => request.toolResults.find(item => item.id === id)
    if (!result('skill-guide')) return replyWithModelTool(request, 'halo_api_ref', { group: 'store' }, 'skill-guide', issues)
    const listed = result('list-library')
    if (!listed) return replyWithModelTool(request, 'Bash', skillCommand('list', { spaceId: null, q: active.name }), 'list-library', issues)
    let inventory: SkillInventory | undefined
    try {
      const response = JSON.parse(listed.text)
      if (response.success) inventory = response.data
    } catch (error) { issues.push(String(error)) }
    const group = inventory?.groups.find(item => item.name === active.name)
    const copy = group?.copies.find(item => item.id === group.effectiveId && item.scope === 'global')
    if (!copy) return { text: 'The library did not return the requested copy.' }
    reference = { id: copy.id, spaceId: null }
    const read = result('read-library')
    if (!read) return replyWithModelTool(request, 'Read', { file_path: copy.path }, 'read-library', issues)
    if (read.error || !read.text.includes(active.body)) return { text: 'Could not verify the skill instructions.' }
    if (!result('disable-library')) {
      return replyWithModelTool(request, 'Bash', skillCommand('set-enabled', { ref: reference, enabled: false }), 'disable-library', issues)
    }
    return { text: answer }
  })
  await openGlobalLibrary(server.page)
  await card(server.page, active.name).click()
  await server.page.getByRole('button', { name: 'Use', exact: true }).click()
  await sendThroughComposer(server.page, `Inspect my global skill ${active.name}, then disable it. Keep its files.`)
  await expect(server.page.locator('.message-assistant').last()).toContainText(answer)
  expect(issues).toEqual([])
  expect(requests[0].tools).toEqual(expect.arrayContaining(['ToolSearch', 'CallTool', 'Read', 'Bash']))
  expect(requests.every(request => JSON.stringify(request.body.tools) === JSON.stringify(requests[0].body.tools))).toBe(true)
  expect(reference).toBeDefined()
  const results = requests.at(-1)!.toolResults
  const guide = results.find(item => item.id === 'skill-guide')?.text
  expect(guide).toContain('/api/skills/list')
  expect(guide).toContain('/api/skills/set-enabled')
  expect(results.find(item => item.id === 'read-library')?.text).toContain(active.body)
  expect(JSON.parse(results.find(item => item.id === 'disable-library')!.text)).toMatchObject({
    success: true, data: { id: reference!.id, enabled: false },
  })
  expect((await server.list()).groups.find(group => group.name === active.name)?.effectiveId).toBeUndefined()
  expect(server.rows().find(row => row.id === active.id)?.status).toBe('paused')
  expect(readFileSync(active.destination, 'utf8')).toBe(active.spec.skill_files!['SKILL.md'])
  await openGlobalLibrary(server.page)
  await expect(card(server.page, active.name).getByText('Disabled', { exact: true })).toBeVisible()
  await info.attach('actual-owner-skill-management', { body: JSON.stringify({ reference, requests }, null, 2), contentType: 'application/json' })
})

test('the published commands disable only the current workspace copy', binding('capabilities.skill-library-server.workspace-management'), async ({ skillServer: server }) => {
  const home = await server.request<{ id: string; path: string }>('/api/spaces/halo')
  const active = server.records.find(item => item.kind === 'active')!
  const directory = join(home.path, 'artifacts', '.agents', 'skills', active.name)
  const file = join(directory, 'SKILL.md')
  const content = skillMarkdown(active.name, 'Only this workspace copy should be disabled.')
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, content, { flag: 'wx' })
  const list = () => server.request<SkillInventory>('/api/skills/list', { spaceId: home.id, q: active.name })
  const before = (await list()).groups.find(group => group.name === active.name)!
  const local = before.copies.find(copy => copy.spaceId === home.id)!
  const global = before.copies.find(copy => copy.scope === 'global')!
  expect(before.effectiveId).toBe(local.id)
  const manual = readFileSync(new URL('../../../resources/api-ref/store.txt', import.meta.url), 'utf8')
  const example = (action: string) => {
    const start = manual.indexOf(`curl -sX POST "$HALO_API_URL/api/skills/${action}"`)
    expect(start).toBeGreaterThan(-1)
    return manual.slice(start, manual.indexOf('\n     # body:', start))
  }
  const lookup = example('list')
  const disable = example('set-enabled')
  const issues: string[] = []
  const answer = 'Disabled only the workspace copy.'
  server.model!.respond(request => {
    const result = (id: string) => request.toolResults.find(item => item.id === id)
    const guide = result('store-guide')
    if (!guide) return replyWithModelTool(request, 'halo_api_ref', { group: 'store' }, 'store-guide', issues)
    if (!guide.text.includes(lookup) || !guide.text.includes(disable)) return { text: 'Missing skill commands.' }
    const listed = result('workspace-list')
    if (!listed) return replyWithModelTool(request, 'Bash', { command: lookup }, 'workspace-list', issues)
    if (!listed.text.includes(local.id)) return { text: 'Missing workspace copy.' }
    const saved = result('workspace-disable')
    if (!saved) return replyWithModelTool(request, 'Bash', { command: disable.replace('<copy.id>', local.id) }, 'workspace-disable', issues)
    return { text: saved.text.includes(local.id) && !saved.error ? answer : 'Disable failed.' }
  })
  await openGlobalLibrary(server.page)
  await server.page.getByRole('combobox', { name: 'Workspace', exact: true }).selectOption(home.id)
  await card(server.page, active.name).click()
  await server.page.getByRole('button', { name: 'Use', exact: true }).click()
  await sendThroughComposer(server.page, `Disable only the current workspace copy of ${active.name}.`)
  await expect(server.page.locator('.message-assistant').last()).toContainText(answer)
  expect(issues).toEqual([])
  const after = (await list()).groups.find(group => group.name === active.name)!
  expect(after.copies.find(copy => copy.id === local.id)?.enabled).toBe(false)
  expect(after.effectiveId).toBe(global.id)
  expect(readFileSync(file, 'utf8')).toBe(content)
  expect(readFileSync(active.destination, 'utf8')).toBe(active.spec.skill_files!['SKILL.md'])
})

test('the skill tool loads only an enabled file and rejects a disabled name in the same real conversation', binding('capabilities.skill-library-server.tool'), async ({ skillServer: server }, info) => {
  const active = server.records.find(item => item.kind === 'active')!
  const paused = server.records.find(item => item.kind === 'paused')!
  const model = server.model!
  const requests: ModelRequest[] = []
  const answer = 'The enabled reference loaded and the disabled reference stayed unavailable.'
  model.respond(request => {
    requests.push(request)
    const tool = request.tools.find(name => name === 'Skill') ?? 'Skill'
    if (request.sequence === 1) return { tools: [{ id: 'enabled-reference', name: tool, input: { skill: active.name } }] }
    if (request.sequence === 2) return { tools: [{ id: 'disabled-reference', name: tool, input: { skill: paused.name } }] }
    return { text: answer }
  })
  await openGlobalLibrary(server.page)
  await card(server.page, active.name).click()
  await server.page.getByRole('button', { name: 'Use', exact: true }).click()
  expect(model.exchanges).toHaveLength(0)
  await sendThroughComposer(server.page, 'Read the available workflow, then check that the disabled reference stays unavailable.')
  await expect(server.page.locator('.message-assistant').last()).toContainText(answer)
  await expect.poll(() => requests.length).toBe(3)
  expect(requests[0].tools).toContain('Skill')
  const loaded = requests[1].toolResults.find(result => result.id === 'enabled-reference')
  expect(loaded).toBeDefined()
  expect(loaded!.text).toContain(active.body)
  expect(loaded!.error).toBe(false)
  const refused = requests[2].toolResults.find(result => result.id === 'disabled-reference')
  expect(refused).toBeDefined()
  expect(refused!.text).not.toContain(paused.body)
  expect(refused!.text).toContain(`Skill '${paused.name}' not found`)
  if (requests[2].protocol === 'anthropic') expect(refused!.error).toBe(true)
  expect(readFileSync(active.destination, 'utf8')).toBe(active.spec.skill_files!['SKILL.md'])
  expect(readFileSync(paused.destination, 'utf8')).toBe(paused.spec.skill_files!['SKILL.md'])
  expect((await server.list()).groups.find(item => item.name === paused.name)?.effectiveId).toBeUndefined()
  await info.attach('actual-skill-tool-results', { body: JSON.stringify({ loaded, refused, requests }, null, 2), contentType: 'application/json' })
})
