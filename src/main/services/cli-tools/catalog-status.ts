/** What an administrator catalog read says about installed tools, and the deliveries this device refused. */

import type { CliToolContext } from './context'
import { compareSemver } from '../../../shared/semver'
import { EXTERNAL_VERSION, type CliDeliveryFailure, type CliToolState } from './state'
import { pruneSkills } from './skills'

/** Catalog facts about one tool, as `applyCatalogStatus` consumes them. */
export interface CatalogToolStatus {
  id: string
  revoked: boolean
  /** The catalog delivers this tool to every device (see `CliToolRecord.autoInstall`). */
  autoInstall?: boolean
  /** Approved versions the catalog lists now, with the sha256 of each one's current bundle. */
  versions: Record<string, string>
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
    const entry = catalog.get(key.slice(0, at))
    const version = key.slice(at + 1)
    if (entry?.versions[version] !== undefined && entry.versions[version] === failure.bundle) continue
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
    if (entry) tool.revoked = entry.revoked
    // An entry without versions does not carry the flag, so it keeps the last one seen.
    if (entry?.autoInstall) tool.autoInstall = true
    else if (!entry || listed.length > 0) delete tool.autoInstall
    const catalogVersions = Object.entries(tool.versions).filter(([, v]) => v.source === 'catalog')
    if (catalogVersions.length > 0) {
      const gone = !entry || (!entry.revoked && listed.length === 0 && !tool.autoInstall)
      if (gone) tool.delisted = true
      else delete tool.delisted
      for (const [version, record] of catalogVersions) {
        if (entry && !listed.includes(version)) record.withdrawn = true
        else delete record.withdrawn
      }
    }
    const installed = Object.keys(tool.versions).filter(v => v !== EXTERNAL_VERSION)
    const best = entry && !entry.revoked
      ? listed.filter(v => !entry.unsupported?.includes(v)).sort(compareSemver).pop()
      : undefined
    if (best && installed.length > 0 && installed.every(v => compareSemver(best, v) > 0)) {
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
): Promise<void> {
  const state = await ctx.readState()
  state.deliveryFailures = { ...state.deliveryFailures, [`${id}@${version}`]: { ...failure, at: new Date().toISOString() } }
  await ctx.writeState(state)
  ctx.log.error('[CliTools] Delivered version refused; retried when the catalog changes it or on the user\'s Sync', {
    tool: `${id}@${version}`, code: failure.code,
  })
}
