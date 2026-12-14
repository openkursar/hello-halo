/** What an administrator catalog read says about installed tools, and the deliveries this device refused. */

import type { CliToolContext } from './context'
import { orderSemver } from '../../../shared/semver'
import { EXTERNAL_VERSION, matchesRevisionTarget, type CliDeliveryFailure, type CliToolRecord, type CliToolState } from './state'
import { pruneSkills } from './skills'

/** Catalog facts about one tool, as `applyCatalogStatus` consumes them. */
export interface CatalogToolStatus {
  id: string
  revoked: boolean
  /** The catalog delivers this tool to every device (see `CliToolRecord.autoInstall`). */
  autoInstall?: boolean
  /** Approved versions the catalog lists now, with the sha256 of each one's current bundle. */
  versions: Record<string, string>
  /** Approved native partner versions temporarily lacking a delivery; never install or offer them. */
  unavailableVersions?: string[]
  /** Listed versions this device cannot install (platform or runtime); never offered as an update. */
  unsupported?: string[]
}

/** Drop failures of versions the catalog no longer lists as they failed; true when any was dropped. */
function pruneDeliveryFailures(state: CliToolState, catalog: Map<string, CatalogToolStatus>): boolean {
  const failures = state.deliveryFailures
  if (!failures) return false
  let pruned = false
  for (const [key, failure] of Object.entries(failures)) {
    const at = key.lastIndexOf('@')
    const id = key.slice(0, at)
    const entry = catalog.get(id)
    const version = key.slice(at + 1)
    // Older builds could leave a revision failure behind after uninstall.
    if (entry?.versions[version] === failure.bundle && (entry?.autoInstall || state.tools[id]?.versions[version])) continue
    delete failures[key]
    pruned = true
  }
  if (Object.keys(failures).length === 0) delete state.deliveryFailures
  return pruned
}

export async function applyCatalogStatus(ctx: CliToolContext, catalog: CatalogToolStatus[]): Promise<string[]> {
  const state = await ctx.readState()
  const byId = new Map(catalog.map(t => [t.id, t]))
  const changed: string[] = []
  for (const [id, tool] of Object.entries(state.tools)) {
    const before = JSON.stringify(tool)
    const entry = byId.get(id)
    const listed = entry ? Object.keys(entry.versions) : []
    // A temporary delivery failure can preserve access, never restore it.
    const preservationOnly = tool.revoked && listed.length === 0 &&
      entry?.unavailableVersions?.some(version => tool.versions[version]?.nativePlatform)
    if (entry && !preservationOnly) tool.revoked = entry.revoked
    // An entry without versions does not carry the flag, so it keeps the last one seen.
    if (entry?.autoInstall) tool.autoInstall = true
    else if (!entry || listed.length > 0) delete tool.autoInstall
    const catalogVersions = Object.entries(tool.versions).filter(([, v]) => v.source === 'catalog')
    if (catalogVersions.length > 0) {
      let retained = false
      for (const [version, record] of catalogVersions) {
        const unavailable = record.nativePlatform && !record.withdrawn && !tool.delisted && !tool.revoked &&
          entry?.unavailableVersions?.includes(version)
        if (unavailable) retained = true
        if (entry && !listed.includes(version) && !unavailable) record.withdrawn = true
        else delete record.withdrawn
      }
      const gone = !entry || (!entry.revoked && listed.length === 0 && !tool.autoInstall && !retained)
      if (gone) tool.delisted = true
      else delete tool.delisted
    }
    const installed = Object.keys(tool.versions).filter(v => v !== EXTERNAL_VERSION)
    const best = entry && !entry.revoked
      ? listed.filter(v => !entry.unsupported?.includes(v)).sort(orderSemver).pop()
      : undefined
    if (best && installed.length > 0 && installed.every(v => orderSemver(best, v) > 0)) {
      tool.catalogUpdate = best
    } else {
      delete tool.catalogUpdate
    }
    if (JSON.stringify(tool) !== before) changed.push(id)
  }
  const prunedFailures = pruneDeliveryFailures(state, byId)
  if (changed.length > 0 || prunedFailures) {
    await ctx.writeState(state)
    if (changed.length > 0) ctx.log.log('[CliTools] Catalog status applied', { changed })
  }
  await pruneSkills(ctx, state)
  return changed
}

export async function recordDeliveryFailure(
  ctx: CliToolContext,
  id: string,
  version: string,
  failure: Omit<CliDeliveryFailure, 'at'>,
  expected?: CliToolRecord,
): Promise<boolean> {
  const state = await ctx.readState()
  if (expected && !matchesRevisionTarget(state.tools[id], version, expected)) {
    ctx.log.log('[CliTools] Ignored obsolete revision failure; installation, selection or status changed', {
      tool: `${id}@${version}`, code: failure.code,
    })
    return false
  }
  state.deliveryFailures = { ...state.deliveryFailures, [`${id}@${version}`]: { ...failure, at: new Date().toISOString() } }
  await ctx.writeState(state)
  ctx.log.error('[CliTools] Delivered version refused; retried when the catalog changes it or on the user\'s Sync', {
    tool: `${id}@${version}`, code: failure.code,
  })
  return true
}
