/** Current version, revocation, disabling and removal of installed tools, and deferred deletion of their files. */

import { existsSync } from 'fs'
import { physicalFiles } from './physical-files'
import type { CliToolContext } from './context'
import { CliToolError } from './contract/errors'
import { integrityShortHex } from './contract/payload'
import { isSemver, orderSemver } from '../../../shared/semver'
import { assertToolOrigin, dropDeliveryFailure, setTreeReadOnly, sha256, type CliToolRecord, type CliToolState, type CliToolVersionRecord } from './state'
import { pruneSkills } from './skills'
import { variantParent } from './support-variants'

export function versionDir(id: string, version: string, integrity: string, nativeArchive?: string, asar?: string): string {
  const base = `store/${id}/${version}-${integrityShortHex(integrity)}`
  if (asar) return `${base}-asar-${asar.slice(0, 12)}`
  return nativeArchive ? `${base}-native-${nativeArchive.slice(0, 12)}` : base
}

/** Retire only automatic copies; the previous selection stays available for immediate rollback. */
export async function commitSelection(ctx: CliToolContext, state: CliToolState, id: string, version: string): Promise<void> {
  const tool = state.tools[id]
  const previous = tool.current
  tool.current = version
  const pending = state.pendingCleanup?.length ?? 0
  if (previous && previous !== version && /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(id)) {
    retireCopies(state, id, previous)
  }
  await ctx.writeState(state)
  if (state.pendingCleanup && state.pendingCleanup.length > pending) {
    ctx.retiredCopies ??= new Set()
    for (let i = pending; i < state.pendingCleanup.length; i++) ctx.retiredCopies.add(state.pendingCleanup[i])
  }
}

function retireCopies(state: CliToolState, id: string, previous: string): void {
  const tool = state.tools[id]
  for (const [key, record] of Object.entries(tool.versions)) {
    if (key === previous || key === tool.current || record.autoCached !== true || record.source !== 'catalog' ||
        record.external || !record.bundle || !isSemver(key) || !/^[a-f0-9]{64}$/.test(record.archiveSha256)) continue
    if (record.dir !== versionDir(id, key, record.integrity, record.nativePlatform ? record.archiveSha256 : undefined, record.asar?.sha256)) continue
    delete tool.versions[key]
    dropDeliveryFailure(state, `${id}@${key}`)
    // A command may still hold this directory. Commit the selection before any file reclamation.
    state.pendingCleanup ??= []
    state.pendingCleanup.push(record.dir)
  }
}

export async function activateVersion(ctx: CliToolContext, id: string, version: string): Promise<{ current: string; previous: string | null }> {
  const state = await ctx.readState()
  const tool = state.tools[id]
  if (!tool?.versions[version]) throw new CliToolError('NOT_FOUND', `${id}@${version} is not installed`)
  assertToolOrigin(tool, tool.versions[version].source, version)
  const previous = tool.current
  await commitSelection(ctx, state, id, version)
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

/** Bind confirmation to the installation and every copy, not a reusable version number. */
export function presetRestore(id: string, tool: CliToolRecord | undefined) {
  if (!tool?.current || tool.versions[tool.current]?.source !== 'user-import' || tool.revoked || tool.delisted) return
  const entries = Object.entries(tool.versions)
  const version = entries.filter(([, record]) => record.source === 'preset' && !record.withdrawn)
    .map(([key]) => key).sort(orderSemver).pop()
  if (!version) return
  return { version, imports: entries.filter(([, record]) => record.source === 'user-import').length, snapshot: sha256(JSON.stringify([id, tool])) }
}

export async function restorePreset(
  ctx: CliToolContext, id: string, snapshot: string,
  verify: (ctx: CliToolContext, id: string, version: string, record: CliToolVersionRecord) => Promise<void>,
): Promise<void> {
  const state = await ctx.readState()
  const tool = state.tools[id]
  const plan = presetRestore(id, tool)
  if (!plan || plan.snapshot !== snapshot) throw new CliToolError('VERSION_CONFLICT', 'The installation changed before confirmation')
  const target = tool.versions[plan.version]
  const victims = Object.entries(tool.versions).filter(([, record]) => record.source === 'user-import')
    .map(([version, record]) => ({ id, version, record }))
  for (const { version, record } of [...victims, { version: plan.version, record: target }]) {
    if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(id) || !isSemver(version) || record.external || record.nativePlatform ||
        record.dir !== versionDir(id, version, record.integrity, undefined, record.asar?.sha256) || state.pendingCleanup?.includes(record.dir)) {
      throw new CliToolError('STATE_CORRUPT', 'Invalid installed copy')
    }
  }
  await verify(ctx, id, plan.version, target)
  tool.current = plan.version
  for (const { version } of victims) delete tool.versions[version]
  const deferred = await dropFiles(ctx, state, victims)
  ctx.log.log('[CliTools] Restored built-in tool', { tool: id, version: plan.version, removed: victims.length, deferred: deferred.length })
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
  // A failed upgrade may name a version that never reached this installation.
  for (const label of Object.keys(state.deliveryFailures ?? {})) {
    if (label.startsWith(`${id}@`)) dropDeliveryFailure(state, label)
  }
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
  await physicalFiles().rm(dir, { recursive: true, force: true })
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
