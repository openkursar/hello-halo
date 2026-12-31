import { beforeEach, describe, expect, it, vi } from 'vitest'

const { manager, teamStore } = vi.hoisted(() => ({
  teamStore: { listDirectoryMemberships: vi.fn() },
  manager: { install: vi.fn(), listApps: vi.fn() },
}))

vi.mock('../../../../src/main/services/agent/resolved-sdk', () => ({
  tool: (name: string, _description: string, _schema: unknown, handler: Function) => ({ name, handler }),
  createSdkMcpServer: (options: unknown) => options,
}))
vi.mock('../../../../src/main/apps/manager', () => ({ getAppManager: () => manager }))
vi.mock('../../../../src/main/apps/runtime', async () => {
  const { flagCollaborationOnly } = await import('../../../../src/main/apps/runtime/people-directory')
  return {
    getAppRuntime: () => null,
    flagListedApps: (apps: Parameters<typeof flagCollaborationOnly>[0]) => flagCollaborationOnly(apps, teamStore),
  }
})
vi.mock('../../../../src/main/store', () => ({ findSkillListing: vi.fn() }))
vi.mock('../../../../src/main/store/registry.service', () => ({ installRequiredSkills: vi.fn() }))
vi.mock('../../../../src/main/apps/team', () => ({ getTeamService: () => null }))
vi.mock('../../../../src/main/apps/runtime/team', () => ({ getActiveTeamRuntime: () => null }))
vi.mock('../../../../src/main/apps/runtime/team/team-tools', () => ({ createCoordinationMcpServer: () => ({ name: 'halo-team' }) }))
vi.mock('../../../../src/main/services/official-docs-mcp', () => ({ CREATE_GUIDE_PATH: 'create-digital-human/SKILL.md' }))

import { createHaloAppsMcpServer } from '../../../../src/main/apps/conversation-mcp'

interface ObservedTool {
  name: string
  handler: (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>
}

function toolsForSession(guideConsulted = () => false) {
  const server = createHaloAppsMcpServer('space', guideConsulted) as unknown as { tools: ObservedTool[] }
  return Object.fromEntries(server.tools.map(tool => [tool.name, tool.handler]))
}

beforeEach(() => { vi.resetAllMocks() })

describe('Halo Apps server', () => {
  it('exposes only automation operations', () => {
    expect(Object.keys(toolsForSession()).sort()).toEqual([
      'create_automation_app', 'delete_automation_app', 'get_automation_status', 'list_automation_apps',
      'pause_automation_app', 'resume_automation_app', 'trigger_automation_app', 'update_automation_app',
    ])
  })

  it('requires each session to consult the authoring guide before validating a spec', async () => {
    let consulted = false
    const create = toolsForSession(() => consulted).create_automation_app
    expect((await create({ spec: '{}' })).content[0].text).toContain('Read the authoring guide first')
    consulted = true
    expect((await create({ spec: '{}' })).content[0].text).toContain('Spec validation failed')
    expect((await toolsForSession().create_automation_app({ spec: '{}' })).content[0].text).toContain('Read the authoring guide first')
    expect(manager.install).not.toHaveBeenCalled()
  })

  it('lists installed digital humans except those belonging only to temporary collaborations', async () => {
    manager.listApps.mockReturnValue([
      { id: 'temporary', status: 'active', spec: { type: 'automation', name: 'Temporary', description: 'Temporary work' } },
      { id: 'mixed', status: 'active', spec: { type: 'automation', name: 'Mixed', description: 'Shared work' } },
      { id: 'standing', status: 'paused', spec: { type: 'automation', name: 'Standing', description: 'Standing work' } },
      { id: 'removed', status: 'uninstalled', spec: { type: 'automation', name: 'Removed', description: 'Removed work' } },
    ])
    teamStore.listDirectoryMemberships.mockReturnValue([
      { appId: 'temporary', ephemeral: true }, { appId: 'mixed', ephemeral: true },
      { appId: 'mixed', ephemeral: false }, { appId: 'standing', ephemeral: false },
    ])
    const result = await toolsForSession().list_automation_apps({})
    expect(manager.listApps).toHaveBeenCalledWith({ spaceId: 'space', type: 'automation' })
    expect(teamStore.listDirectoryMemberships).toHaveBeenCalledTimes(1)
    expect(result.isError).toBeUndefined()
    expect(result.content[0].text.split('\n')).toEqual([
      '- ID: mixed | Name: Mixed | Status: active | Description: Shared work',
      '- ID: standing | Name: Standing | Status: paused | Description: Standing work',
    ])
  })
})
