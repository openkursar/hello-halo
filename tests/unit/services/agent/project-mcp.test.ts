import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const state = vi.hoisted(() => ({
  enabled: false,
  workspaces: new Map<string, string>(),
  installed: new Map<string, Array<{ specId: string; status: string }>>(),
}))
vi.mock('../../../../src/main/foundation/config.service', () => ({ isProjectMcpEnabled: () => state.enabled }))
vi.mock('../../../../src/main/services/conversation.service', () => ({ onConversationDeleted: vi.fn() }))
vi.mock('../../../../src/main/services/space.service', () => ({ getProjectWorkingDir: (id: string) => state.workspaces.get(id) }))
vi.mock('../../../../src/main/services/app-bridge', () => ({
  getAppManager: () => ({ listEffectiveMcpApps: (id: string) => state.installed.get(id) ?? [] }),
}))
vi.mock('../../../../src/main/services/security-policy', () => ({ isMcpCommandBlocked: (command: string) => command === 'shell-blocked-by-policy' }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, realpath: vi.fn(actual.realpath) }
})

import { realpath } from 'node:fs/promises'
import { conversationProjectMcp } from '../../../../src/main/services/agent/project-mcp'
import { readProjectMcp } from '../../../../src/main/services/project-mcp'
import { addProjectMcpServers, prepareProjectMcp } from '../../../../src/main/services/agent/mcp/space-assembly'

let conversationNumber = 0
const newConversation = () => `fixture-${++conversationNumber}`

const http = { type: 'http', url: 'http://127.0.0.1:12345/mcp' }
const stdio = { command: 'node', args: ['fixture.js'], env: { FIXTURE: 'synthetic' } }
let project: string
let otherProject: string
const write = (servers: Record<string, unknown>, dir = project) => writeFile(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: servers }))

beforeEach(async () => {
  project = await mkdtemp(join(tmpdir(), 'halo-project-mcp-'))
  otherProject = await mkdtemp(join(tmpdir(), 'halo-other-project-'))
  state.enabled = false
  state.workspaces.set('alpha', project)
  state.workspaces.set('beta', project)
  state.workspaces.set('other', otherProject)
})

afterEach(async () => {
  state.workspaces.clear()
  state.installed.clear()
  vi.mocked(realpath).mockClear()
  await Promise.all([project, otherProject].map(dir => rm(dir, { recursive: true, force: true })))
})

describe('project MCP opt-in', () => {
  it('does not probe files while off or read from a different directory', async () => {
    await write({ records: http })
    const off = newConversation()
    expect(await conversationProjectMcp('alpha', off, project)).toBeUndefined()
    state.enabled = true
    expect(await conversationProjectMcp('alpha', newConversation(), otherProject)).toBeUndefined()
    expect(await conversationProjectMcp('alpha', off, project)).toBeUndefined()
    expect(realpath).not.toHaveBeenCalled()
    expect(await conversationProjectMcp('alpha', newConversation(), project)).toEqual({ records: http })
  })

  it('reads once per conversation, even across edits and changes to the preference', async () => {
    state.enabled = true
    await write({ records: http })
    const id = newConversation()
    const original = await conversationProjectMcp('alpha', id, project)
    vi.mocked(realpath).mockClear()
    await write({ records: stdio })
    expect(await conversationProjectMcp('alpha', id, project)).toBe(original)
    expect(realpath).not.toHaveBeenCalled()
    expect(await conversationProjectMcp('alpha', newConversation(), project)).toMatchObject({ records: { ...stdio, type: 'stdio' } })
    state.enabled = false
    expect(await conversationProjectMcp('alpha', id, project)).toBe(original)
    expect(await conversationProjectMcp('alpha', newConversation(), project)).toBeUndefined()
  })

  it('reserves built-ins and installed names, including paused installations and case variants', async () => {
    state.enabled = true
    state.installed.set('alpha', [{ specId: 'existing', status: 'paused' }])
    await write({ 'ai-terminal': http, 'Web-Search': http, 'halo-unused': http, Existing: http, records: http })
    const input = (await conversationProjectMcp('alpha', newConversation(), project))!
    const prepare = () => prepareProjectMcp('alpha', input, id => id === 'ai-terminal')
    const binding = prepare()
    expect(binding?.servers).toEqual({ records: http })
    expect(binding?.installed).toEqual([{ specId: 'existing', status: 'paused' }])
    const mounted = { Records: { type: 'sdk' } }
    expect(addProjectMcpServers(mounted, binding!)).toEqual(new Set())
    expect(mounted).toEqual({ Records: { type: 'sdk' } })
    state.installed.set('alpha', [{ specId: 'existing', status: 'paused' }, { specId: 'records', status: 'active' }])
    expect(prepare()).toBeUndefined()
  })
})

describe('bounded project file reader', () => {
  it.each([
    [{ records: { ...stdio, command: 'shell-blocked-by-policy' } }, 'blocked'],
    [{ records: { ...stdio, env: { TOKEN: '${TOKEN}' } } }, 'invalid'],
    [{ records: { ...http, headers: { authorization: 'bad\nheader' } } }, 'invalid'],
    [{ records: { ...http, url: 'file:///etc/hosts' } }, 'invalid'],
    [{ records: { ...http, type: 'sdk' } }, 'invalid'],
    [{ 'two__segments': http }, 'invalid'],
    [{ constructor: http }, 'invalid'],
    [{ records: http, RECORDS: http }, 'invalid'],
  ] as const)('refuses unsupported or ambiguous configuration %#', async (servers, issue) => {
    await write(servers)
    expect(await readProjectMcp(project)).toEqual({ success: false, issue })
  })

  it('bounds the raw bytes of an otherwise valid project file', async () => {
    const file = join(project, '.mcp.json')
    const config = JSON.stringify({ mcpServers: { records: http } }).padEnd(64 * 1024)
    await writeFile(file, config)
    expect(await readProjectMcp(project)).toEqual({ success: true, data: { servers: { records: http } } })
    await writeFile(file, config + ' ')
    expect(await readProjectMcp(project)).toEqual({ success: false, issue: 'too-large' })
  })

  it.skipIf(process.platform === 'win32')('rejects a symlink instead of following it', async () => {
    await write({ records: http }, otherProject)
    await symlink(join(otherProject, '.mcp.json'), join(project, '.mcp.json'))
    expect(await readProjectMcp(project)).toEqual({ success: false, issue: 'unreadable' })
  })
})
