/** How the management view shows installed tools, projected from state. */

import { orderSemver } from '../../../shared/semver'
import { EXTERNAL_VERSION, toolBlock, type CliToolState } from './state'
import type { PackagePreview } from './importer'
import type { CliToolSkillSummary } from './skills'
import type {
  CliDeliveryFailureView,
  CliToolView,
  CliToolVersionView,
} from '../../../shared/types/cli-tools'

export function deliveryFailureViews(state: CliToolState): CliDeliveryFailureView[] {
  return Object.entries(state.deliveryFailures ?? {}).map(([key, failure]) => {
    const at = key.lastIndexOf('@')
    return { id: key.slice(0, at), ...(failure.name ? { name: failure.name } : {}), version: key.slice(at + 1), code: failure.code }
  })
}

/**
 * Pure projection of state; exported for tests. `launched` holds the store
 * directories this process gave launchers to: a version among them that is no
 * longer current may still run a command, so its removal waits.
 */
export function buildToolViews(
  state: CliToolState,
  launched: ReadonlySet<string> = new Set(),
  skills: Record<string, CliToolSkillSummary> = {},
): CliToolView[] {
  return Object.entries(state.tools).map(([id, tool]): CliToolView => {
    const block = toolBlock(tool)
    const current = tool.current ? tool.versions[tool.current] : undefined
    const versions: CliToolVersionView[] = Object.entries(tool.versions)
      .sort(([a], [b]) => (a === EXTERNAL_VERSION ? 1 : b === EXTERNAL_VERSION ? -1 : orderSemver(b, a)))
      .map(([version, record]) => ({
        version,
        source: record.source,
        current: tool.current === version,
        commands: record.commands.map(c => c.name),
        importedAt: record.importedAt,
        ...(record.minNode ? { minNode: record.minNode } : {}),
        ...(record.sideEffects ? { sideEffects: record.sideEffects } : {}),
        ...(record.auth ? { auth: record.auth } : {}),
        ...(record.withdrawn ? { withdrawn: true } : {}),
        inUse: tool.current !== version && !!record.dir && launched.has(record.dir),
        removable: tool.current !== version && record.source !== 'preset' && !(record.source === 'catalog' && tool.autoInstall),
        ...(record.external
          ? {
              external: {
                path: record.external.path,
                interpreter: record.external.interpreter,
                registeredAt: record.external.registeredAt,
                ...(record.external.changed ? { changed: record.external.changed } : {}),
              },
            }
          : {}),
      }))
    const named = current ?? Object.values(tool.versions).find(v => v.name)
    return {
      id,
      name: named?.name ?? id,
      ...(named?.description ? { description: named.description } : {}),
      current: tool.current,
      status: block ?? 'available',
      disabled: tool.disabled === true,
      revoked: tool.revoked,
      delisted: tool.delisted === true,
      ...(tool.catalogUpdate ? { catalogUpdate: tool.catalogUpdate } : {}),
      hasPreset: Object.values(tool.versions).some(v => v.source === 'preset'),
      adminManaged: tool.autoInstall === true,
      commands: current?.commands.map(c => c.name) ?? [],
      ...(skills[id] ? { skill: { ...skills[id] } } : {}),
      versions,
    }
  }).sort((a, b) => a.name.localeCompare(b.name))
}

export interface UserPackagePreview extends PackagePreview {
  existing: { current: string | null; currentSource: CliToolView['versions'][number]['source'] | null } | null
  sameVersion: 'identical' | 'conflict' | null
  clashes: Record<string, 'tool' | 'path' | null>
}
