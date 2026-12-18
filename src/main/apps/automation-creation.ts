/**
 * Creating an AI-authored digital human: install it, install the skills its spec
 * declares, and remove the app if one fails — neither caller may land a digital
 * human missing the skills it promises. The authoring-guide gate and caller
 * reporting stay with the caller.
 */

import type { AutomationSpec } from './spec'
import type { AppManagerService } from './manager'
import type { SkillDependency } from '../../shared/apps/spec-types'
import { installRequiredSkills } from '../store'
import { getAppRuntime } from './runtime'
import {
  findLoadableSkill, findUndeclaredSkills, listLoadableSkills, normalizeSkillDependencies, type LoadableSkill,
} from './skill-discovery'

/**
 * A spec about to be created: its dependencies normalized, the ones this space
 * cannot load yet (installed right after creation), and the local skills its
 * prompt names without declaring.
 */
function prepareCreatedSkills(spec: AutomationSpec, loadable: LoadableSkill[]): {
  spec: AutomationSpec
  toInstall: SkillDependency[]
  undeclared: string[]
} {
  const normalized: AutomationSpec = spec.requires?.skills
    ? { ...spec, requires: { ...spec.requires, skills: normalizeSkillDependencies(spec.requires.skills, loadable) } }
    : spec
  return {
    spec: normalized,
    toInstall: (normalized.requires?.skills ?? []).filter(dep => !findLoadableSkill(loadable, dep)),
    undeclared: findUndeclaredSkills(normalized, loadable).map(skill => skill.id),
  }
}

/** A declared skill could not be installed, so the digital human was removed again. */
export class SkillDependencyInstallError extends Error {
  constructor(
    message: string,
    /** Dependencies that still needed installing; callers phrase the recovery hint from these. */
    readonly toInstall: SkillDependency[],
    readonly dependencyError?: unknown,
  ) {
    super(message)
    this.name = 'SkillDependencyInstallError'
  }
}

export interface CreatedAutomation {
  appId: string
  /** Prompt-named local skills the spec did not declare; the caller decides how to report them. */
  undeclared: string[]
  /** Non-fatal activation failure; the digital human and its skills stay installed. */
  activationWarning?: string
}

/**
 * Install an automation spec and its declared skills as one operation. A
 * dependency failure rolls the app back — never leave a half-installed digital
 * human that silently runs without the skills it declares.
 */
export async function createAutomationWithSkills(
  manager: AppManagerService,
  spaceId: string | null,
  spec: AutomationSpec,
  userConfig?: Record<string, unknown>,
): Promise<CreatedAutomation> {
  const prepared = prepareCreatedSkills(spec, listLoadableSkills(spaceId, manager))
  const appId = await manager.install(spaceId, prepared.spec, userConfig)

  try {
    if (prepared.toInstall.length > 0) {
      await installRequiredSkills(
        { ...prepared.spec, requires: { ...prepared.spec.requires, skills: prepared.toInstall } },
        spaceId,
      )
    }
  } catch (dependencyError) {
    try {
      await manager.uninstall(appId, { reason: 'system' })
      await manager.deleteApp(appId)
    } catch (rollbackError) {
      console.error(
        `[AutomationCreation] Rollback of ${appId} failed after a skill dependency error: ${(rollbackError as Error).message}`,
      )
    }
    throw new SkillDependencyInstallError(
      dependencyError instanceof Error ? dependencyError.message : String(dependencyError),
      prepared.toInstall,
      dependencyError,
    )
  }

  let activationWarning: string | undefined
  const runtime = getAppRuntime()
  if (runtime) {
    try {
      await runtime.activate(appId)
    } catch (error) {
      activationWarning = error instanceof Error ? error.message : String(error)
      console.warn(`[AutomationCreation] Activation failed (non-fatal) for ${appId}: ${activationWarning}`)
    }
  }

  return { appId, undeclared: prepared.undeclared, activationWarning }
}
