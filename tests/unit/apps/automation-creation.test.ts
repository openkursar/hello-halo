/**
 * A digital human is installed together with the skills its spec declares: an
 * install that leaves them out would run without the tools it promises.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  installRequiredSkills: vi.fn(),
  activate: vi.fn(),
  getAppRuntime: vi.fn(),
  listLoadableSkills: vi.fn(),
}))

vi.mock('../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track: vi.fn(), trackErrorSurface: vi.fn() }
}))
vi.mock('../../../src/main/store', () => ({ installRequiredSkills: state.installRequiredSkills }))
vi.mock('../../../src/main/apps/runtime', () => ({ getAppRuntime: state.getAppRuntime }))
vi.mock('../../../src/main/apps/skill-discovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/apps/skill-discovery')>()
  return { ...actual, listLoadableSkills: state.listLoadableSkills }
})

import { createAutomationWithSkills, SkillDependencyInstallError } from '../../../src/main/apps/automation-creation'
import type { AppManagerService } from '../../../src/main/apps/manager'
import type { LoadableSkill } from '../../../src/main/apps/skill-discovery'
import type { AutomationSpec } from '../../../src/main/apps/spec'

type MockManager = AppManagerService & {
  install: ReturnType<typeof vi.fn>
  uninstall: ReturnType<typeof vi.fn>
  deleteApp: ReturnType<typeof vi.fn>
}

const storeInstall = { id: 'app-image', spaceId: null, specId: 'Image Gen', status: 'active', spec: { type: 'skill', store: { slug: 'acme/image-gen-2', install_source: 'store' } } }
const loadable = [
  { folder: 'Image_Gen', path: '/skills/Image_Gen', app: storeInstall },
  { folder: 'report-builder', path: '/skills/report-builder', app: null },
] as unknown as LoadableSkill[]

function automation(skills?: Array<string | { id: string; bundled?: boolean }>, prompt = 'run report-builder'): AutomationSpec {
  return { type: 'automation', name: 'dh', system_prompt: prompt, requires: skills ? { skills } : undefined } as unknown as AutomationSpec
}

function manager(): MockManager {
  return {
    install: vi.fn().mockResolvedValue('app-1'),
    uninstall: vi.fn().mockResolvedValue(undefined),
    deleteApp: vi.fn().mockResolvedValue(undefined),
  } as unknown as MockManager
}

beforeEach(() => {
  vi.clearAllMocks()
  state.listLoadableSkills.mockReturnValue(loadable)
  state.installRequiredSkills.mockResolvedValue(undefined)
  state.activate.mockResolvedValue(undefined)
  state.getAppRuntime.mockReturnValue({ activate: state.activate })
})

describe('createAutomationWithSkills', () => {
  it('installs only the declared skills this space cannot load, then activates', async () => {
    const app = manager()

    const created = await createAutomationWithSkills(app, 'space-a', automation(['image_gen', 'report-builder', 'acme/remote']))

    expect(app.install).toHaveBeenCalledWith(
      'space-a',
      expect.objectContaining({ requires: { skills: ['acme/image-gen-2', 'report-builder', 'acme/remote'] } }),
      undefined,
    )
    expect(state.installRequiredSkills).toHaveBeenCalledWith(
      expect.objectContaining({ requires: { skills: ['acme/remote'] } }),
      'space-a',
    )
    expect(state.activate).toHaveBeenCalledWith('app-1')
    expect(created).toEqual({ appId: 'app-1', undeclared: [], activationWarning: undefined })
  })

  it('reports prompt-named local skills it did not add to the spec', async () => {
    const app = manager()

    const created = await createAutomationWithSkills(app, 'space-a', automation(undefined, 'first report-builder, then Image_Gen'))

    expect(created.undeclared).toEqual(['acme/image-gen-2', 'report-builder'])
    expect(state.installRequiredSkills).not.toHaveBeenCalled()
  })

  it('rolls the app back when a declared skill cannot be installed', async () => {
    const app = manager()
    state.installRequiredSkills.mockRejectedValue(new Error('Skill "acme/remote" is not available'))

    await expect(
      createAutomationWithSkills(app, 'space-a', automation(['acme/remote'])),
    ).rejects.toMatchObject({
      name: 'SkillDependencyInstallError',
      message: 'Skill "acme/remote" is not available',
      toInstall: ['acme/remote'],
    })
    expect(app.uninstall).toHaveBeenCalledWith('app-1', { reason: 'system' })
    expect(app.deleteApp).toHaveBeenCalledWith('app-1')
    expect(state.activate).not.toHaveBeenCalled()
  })

  it('keeps the installed digital human when activation fails and reports the warning', async () => {
    const app = manager()
    state.activate.mockRejectedValue(new Error('runtime not ready'))

    const created = await createAutomationWithSkills(app, 'space-a', automation(undefined, 'write a report'))

    expect(app.uninstall).not.toHaveBeenCalled()
    expect(created).toEqual({ appId: 'app-1', undeclared: [], activationWarning: 'runtime not ready' })
  })

  it('keeps the dependency error available to the caller', async () => {
    const dependencyError = new Error('offline')
    state.installRequiredSkills.mockRejectedValue(dependencyError)

    const failure = await createAutomationWithSkills(manager(), 'space-a', automation(['acme/remote'])).catch(error => error)

    expect(failure).toBeInstanceOf(SkillDependencyInstallError)
    expect(failure.dependencyError).toBe(dependencyError)
  })
})
