/**
 * The local assistant's digital-human install goes through the same creation
 * flow as create_automation_app: defaults, validation, skill dependencies and
 * rollback are the controller's responsibility; the assistant HTTP branch only
 * selects it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => {
  class DependencyError extends Error {
    readonly toInstall: unknown[]
    constructor(message: string, toInstall: unknown[]) {
      super(message)
      this.name = 'SkillDependencyInstallError'
      this.toInstall = toInstall
    }
  }
  return {
    manager: null as Record<string, unknown> | null,
    create: vi.fn(),
    DependencyError,
  }
})

vi.mock('../../../src/main/apps/manager', () => ({ getAppManager: () => state.manager }))
vi.mock('../../../src/main/apps/runtime', () => ({ getAppRuntime: () => null, listAppTags: vi.fn() }))
vi.mock('../../../src/main/services/agent', () => ({ assertEngineSourceSelection: vi.fn(), resolveDefaultEngine: async () => 'halo' }))
vi.mock('../../../src/main/apps/automation-creation', () => ({
  createAutomationWithSkills: state.create,
  SkillDependencyInstallError: state.DependencyError,
}))

import { createAutomationApp } from '../../../src/main/controllers/app.controller'
import { AppAlreadyInstalledError } from '../../../src/main/apps/manager/errors'

const spec = { type: 'automation', name: 'dh', description: 'runs a report', system_prompt: 'run report-builder' }

beforeEach(() => {
  state.manager = { install: vi.fn() }
  state.create.mockReset().mockResolvedValue({ appId: 'app-1', undeclared: [] })
})

describe('createAutomationApp', () => {
  it('applies the tool defaults, stamps a manual install and delegates the full flow', async () => {
    const result = await createAutomationApp('space-a', spec)

    expect(state.create).toHaveBeenCalledWith(
      state.manager,
      'space-a',
      expect.objectContaining({
        type: 'automation',
        version: '1.0',
        author: 'Halo',
        store: expect.objectContaining({ install_source: 'manual', tags: [] }),
      }),
      undefined,
    )
    expect(result).toEqual({ success: true, data: { appId: 'app-1', activationWarning: undefined } })
  })

  it('passes install-time config through', async () => {
    await createAutomationApp('space-a', spec, { report_url: 'https://example.test' })
    expect(state.create.mock.calls[0][3]).toEqual({ report_url: 'https://example.test' })
  })

  it('refuses an invalid digital human before installing anything', async () => {
    const result = await createAutomationApp('space-a', { type: 'automation', name: 'dh' })
    expect(result).toMatchObject({ success: false, code: 'VALIDATION_FAILED' })
    expect(state.create).not.toHaveBeenCalled()
  })

  it('reports an existing digital human as already installed', async () => {
    state.create.mockRejectedValue(new AppAlreadyInstalledError('dh', 'space-a'))
    expect(await createAutomationApp('space-a', spec)).toMatchObject({ success: false, code: 'ALREADY_INSTALLED' })
  })

  it('says the digital human was removed when a declared skill failed', async () => {
    state.create.mockRejectedValue(new state.DependencyError('Skill "acme/remote" is not available', ['acme/remote']))
    expect(await createAutomationApp('space-a', spec)).toEqual({
      success: false,
      error: 'The digital human was removed because a declared skill could not be installed: Skill "acme/remote" is not available',
    })
  })

  it('reports the manager as not ready instead of failing on it', async () => {
    state.manager = null
    expect(await createAutomationApp('space-a', spec)).toMatchObject({ success: false, code: 'NOT_INITIALIZED' })
    expect(state.create).not.toHaveBeenCalled()
  })

  it('rejects a missing spec', async () => {
    expect(await createAutomationApp('space-a', null)).toMatchObject({ success: false, code: 'VALIDATION_FAILED' })
    expect(state.create).not.toHaveBeenCalled()
  })
})
