/** Current version, revocation, disabling and removal of installed tools, and deferred deletion of their files. */

import { existsSync, promises as fsp } from 'fs'
import type { CliToolContext } from './context'
import { CliToolError } from './contract/errors'
import { dropDeliveryFailure, setTreeReadOnly, type CliToolState, type CliToolVersionRecord } from './state'
import { pruneSkills } from './skills'
import { variantParent } from './support-variants'

export async function activateVersion(ctx: CliToolContext, id: string, version: string): Promise<{ current: string; previous: string | null }> {
  const state = await ctx.readState()
  const tool = state.tools[id]
  if (!tool?.versions[version]) throw new CliToolError('NOT_FOUND', `${id}@${version} is not installed`)
  const previous = tool.current
  tool.current = version
  await ctx.writeState(state)
  ctx.log.log('[CliTools] Current version changed', { tool: id, from: previous, to: version })
  return { current: version, previous }
}

export async function setRevoked(ctx: CliToolContext, id: string, revoked: boolean): Promise<void> {
  const state = await ctx.readState()
  const tool = state.tools[id]
  if (!tool) throw new CliToolError('NOT_FOUND', `${id} is not installed`)
  tool.revoked = revoked
  await ctx.writeState(state)
  ctx.log.log('[CliTools] Revocation changed', { tool: id, revoked })
}

export async function setDisabled(ctx: CliToolContext, id: string, disabled: boolean): Promise<void> {
  const state = await ctx.readState()
  const tool = state.tools[id]
  if (!tool) throw new CliToolError('NOT_FOUND', `${id} is not installed`)
  if (disabled) tool.disabled = true
  else delete tool.disabled
  await ctx.writeState(state)
  ctx.log.log('[CliTools] User disable changed', { tool: id, disabled })
}

export async function removeVersion(ctx: CliToolContext, id: string, version: string): Promise<{ deferred: boolean }> {
  const state = await ctx.readState()
  const tool = state.tools[id]
  const record = tool?.versions[version]
  if (!tool || !record) throw new CliToolError('NOT_FOUND', `${id}@${version} is not installed`)
  if (record.source === 'preset') {
    throw new CliToolError('PRESET_PROTECTED', `${id}@${version} ships with Halo; disable it instead`)
  }
  if (record.source === 'catalog' && tool.autoInstall) {
    throw new CliToolError('ADMIN_MANAGED', `${id}@${version} is delivered by the administrator; disable it instead`)
  }
  if (tool.current === version) {
    throw new CliToolError('IN_USE', `${id}@${version} is the current version`)
  }
  delete tool.versions[version]
  if (Object.keys(tool.versions).length === 0) delete state.tools[id]
  const deferred = await dropFiles(ctx, state, [{ id, version, record }])
  ctx.log.log('[CliTools] Removed version', { tool: `${id}@${version}`, deferred: deferred.length > 0 })
  return { deferred: deferred.length > 0 }
}

export async function removeTool(ctx: CliToolContext, id: string): Promise<{ deferred: number }> {
  const state = await ctx.readState()
  const tool = state.tools[id]
  if (!tool) throw new CliToolError('NOT_FOUND', `${id} is not installed`)
  if (Object.values(tool.versions).some(v => v.source === 'preset')) {
    throw new CliToolError('PRESET_PROTECTED', `${id} ships with Halo; disable it instead`)
  }
  if (tool.autoInstall) {
    throw new CliToolError('ADMIN_MANAGED', `${id} is delivered by the administrator; disable it instead`)
  }
  const victims = Object.entries(tool.versions).map(([version, record]) => ({ id, version, record }))
  delete state.tools[id]
  const deferred = await dropFiles(ctx, state, victims)
  ctx.log.log('[CliTools] Removed tool', { tool: id, versions: victims.length, deferred: deferred.length })
  return { deferred: deferred.length }
}

/**
 * Write `state` (whose records no longer name `victims`), which also takes
 * away their launchers, then delete the victims' store directories. One this
 * process gave launchers to may still run a command, so it waits in
 * `pendingCleanup` for the next start, as does one that cannot be deleted
 * now. State is written first: a crash afterwards leaves an orphan
 * directory, never a record pointing at deleted files.
 */
async function dropFiles(
  ctx: CliToolContext,
  state: CliToolState,
  victims: Array<{ id: string; version: string; record: CliToolVersionRecord }>,
): Promise<string[]> {
  const now: string[] = []
  const deferred: string[] = []
  for (const { id, version, record } of victims) {
    if (record.source === 'catalog') dropDeliveryFailure(state, `${id}@${version}`)
    if (record.external || !record.dir) continue
    if (ctx.launched.has(record.dir)) deferred.push(record.dir)
    else now.push(record.dir)
  }
  if (deferred.length > 0) {
    state.pendingCleanup = [...new Set([...(state.pendingCleanup ?? []), ...deferred])]
  }
  await ctx.writeState(state)
  await pruneSkills(ctx, state)
  const failed: string[] = []
  for (const rel of now) {
    try {
      await deleteVersionDirs(ctx, rel)
    } catch (err) {
      failed.push(rel)
      ctx.log.error('[CliTools] Removed version could not be deleted now; retrying at the next start', {
        dir: rel, code: (err as NodeJS.ErrnoException).code,
      })
    }
  }
  if (failed.length > 0) {
    state.pendingCleanup = [...new Set([...(state.pendingCleanup ?? []), ...failed])]
    await ctx.writeState(state)
  }
  return [...deferred, ...failed]
}

export async function deleteStoreDir(ctx: CliToolContext, rel: string): Promise<void> {
  const dir = ctx.path(...rel.split('/'))
  if (!existsSync(dir)) return
  await setTreeReadOnly(dir, false, ctx.platform)
  await fsp.rm(dir, { recursive: true, force: true })
}

async function deleteVersionDirs(ctx: CliToolContext, rel: string): Promise<void> {
  await deleteStoreDir(ctx, variantParent(rel))
  await deleteStoreDir(ctx, rel)
}

export async function collectPendingCleanup(ctx: CliToolContext, state: CliToolState): Promise<number> {
  const pending = state.pendingCleanup ?? []
  if (pending.length === 0) return 0
  const recorded = new Set<string>()
  for (const tool of Object.values(state.tools)) for (const v of Object.values(tool.versions)) if (v.dir) recorded.add(v.dir)
  const keep: string[] = []
  let removed = 0
  for (const rel of pending) {
    if (recorded.has(rel)) continue
    try {
      await deleteVersionDirs(ctx, rel)
      removed += 1
    } catch (err) {
      keep.push(rel)
      ctx.log.error('[CliTools] Removed version still cannot be deleted', { dir: rel, code: (err as NodeJS.ErrnoException).code })
    }
  }
  if (keep.length > 0) state.pendingCleanup = keep
  else delete state.pendingCleanup
  await ctx.writeState(state)
  if (removed > 0) ctx.log.log('[CliTools] Cleaned up removed versions', { removed, waiting: keep.length })
  return removed
}
