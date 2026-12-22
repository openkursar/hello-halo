/**
 * The app's one CLI tool store. Each usable tool has launchers at a fixed
 * path and a skill that names it; sessions and terminals get nothing added to
 * their environment.
 *
 * Bootstrap calls `initCliTools` with paths only; nothing touches the disk
 * until the idle task prepares the store or a management call needs it. Every
 * failure logs and leaves the tools as they were: a broken tool store never
 * stops a conversation or a terminal from starting.
 */

import { existsSync, promises as fsp } from 'fs'
import { join } from 'path'
import { assertToolOrigin, commandOnPath, type CliToolRecord, type CliToolState } from './state'
import { CliToolError, isCliToolError, type CliToolErrorCode } from './contract/errors'
import type { BundleReference } from './contract/bundle'
import type { ImportResult } from './importer'
import type { RegisterExternalOptions } from './externals'
import type { CatalogToolStatus } from './catalog-status'
import type { CliToolGuide, CliToolsOverview, CliToolsPreparation } from '../../../shared/types/cli-tools'
import {
  getHostOptions, getStore, markCliToolSnapshotPrepared, peekCliToolPreparation, refreshToolSnapshot, requireStore,
  setPreparationStep,
} from './instance'
import { importPresets, shipsPresets } from './presets'
import { catalogSignatureMode, verifyDelivery } from './delivery'
import { buildToolViews, deliveryFailureViews, type UserPackagePreview } from './overview'

export {
  batchCurrentToolChanges,
  getPreparedCurrentToolsRevision,
  initCliTools,
  isCliToolSnapshotPrepared,
  isCliToolUsable,
  isToolSkillCurrent,
  onDidChangeCurrentTools,
  onDidChangePreparation,
  peekCliToolPreparation,
  peekOrganizationTools,
  readCurrentToolSkills,
  recordCliToolSkill,
} from './instance'
export type { CliToolsHostOptions, OrganizationTool } from './instance'
export { shouldActivatePreset } from './presets'
export { catalogSignatureMode } from './delivery'
export { buildToolViews } from './overview'
export type { UserPackagePreview } from './overview'

let prepared: Promise<void> | null = null
let verifiedPresets: Map<string, BundleReference> | null = new Map()

const installing = new Map<string, Set<AbortController>>()

/** Track only active requests: a removal invalidates even a request still waiting for the catalog. */
export async function prepareForCatalogInstall<T>(
  id: string, version: string,
  install: (before: CliToolRecord | undefined, preset: BundleReference | undefined, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const presets = verifiedPresets
  const requests = installing.get(id) ?? new Set<AbortController>()
  const request = new AbortController()
  requests.add(request)
  installing.set(id, requests)
  try {
    const state = await readCliToolState()
    return await install(state?.tools[id], presets?.get(`${id}@${version}`), request.signal)
  } finally {
    requests.delete(request)
    if (!requests.size) installing.delete(id)
  }
}

/**
 * Delete versions removed while an earlier process could still run them,
 * import the packages shipped with this build, and bring every launcher up to
 * date. Runs once, from the idle task or the first management call. A
 * computer with no tool store and a build that ships no tools has nothing to
 * prepare: nothing is read or created until the first import or registration.
 */
export function prepareCliTools(): Promise<void> {
  if (!prepared) prepared = runPrepare()
  return prepared
}

async function runPrepare(): Promise<void> {
  const cliStore = getStore()
  const options = getHostOptions()
  try {
    if (!cliStore || !options) return
    if (!existsSync(join(options.root, 'state.json')) && !(await shipsPresets(options.presetDir))) return
    await cliStore.collectPendingCleanup()
    await fsp.rm(join(options.root, 'downloads'), { recursive: true, force: true })
    if (options.presetDir) {
      await importPresets(cliStore, options.presetDir, options.root, setPreparationStep,
        ref => verifiedPresets?.set(`${ref.id}@${ref.version}`, ref))
    }
    await cliStore.syncLaunchers()
    await refreshToolSnapshot()
  } catch (err) {
    console.error('[CliTools] Preparing the tool store failed; sessions continue without changes', {
      code: isCliToolError(err) ? err.code : 'UNEXPECTED',
      message: err instanceof Error ? err.message : String(err),
    })
    // The tools of the last state are still installed.
    await refreshToolSnapshot()
  } finally {
    verifiedPresets = null
    markCliToolSnapshotPrepared()
  }
}

/**
 * Installed tools for display, without waiting for preparation (which this
 * starts if it has not begun); `preparation` is set while it runs. State is
 * written atomically, so a read during preparation sees a whole earlier state.
 * Null when the host has no store.
 */
export async function peekCliToolState(): Promise<{ state: CliToolState; preparation: CliToolsPreparation | null } | null> {
  const cliStore = getStore()
  if (!cliStore) return null
  void prepareCliTools()
  const preparation = peekCliToolPreparation()
  return { state: await cliStore.readState(), preparation }
}

/** Installed tools once the store is prepared; null when the host has no store. */
export async function readCliToolState(): Promise<CliToolState | null> {
  const cliStore = getStore()
  if (!cliStore) return null
  await prepareCliTools()
  return cliStore.readState()
}

/**
 * Install a delivery bundle downloaded from an administrator catalog. The
 * bundle must match the catalog's reference and pass every bundle check; its
 * CLI package then imports with source `catalog` and becomes current, or, when
 * that content is already installed, only its skill and revision change. Any
 * failure leaves the installed versions as they were. A command already
 * running finishes on the version it started with.
 */
export async function installCatalogBundle(
  bytes: Uint8Array, ref: BundleReference, assertListed?: () => void, firstInstall?: AbortSignal,
): Promise<ImportResult> {
  const cliStore = requireStore()
  await prepareCliTools()
  return cliStore.importBundle(await verifyDelivery(bytes, ref, 'catalog'), 'catalog', true, assertListed, firstInstall)
}

/** Apply the live catalog target only to the installation observed before download, or an absent administrator tool. */
export async function realignCatalogBundle(
  bytes: Uint8Array, ref: BundleReference, expected: CliToolRecord | null, assertListed?: () => void,
): Promise<boolean> {
  const cliStore = requireStore()
  await prepareCliTools()
  return cliStore.realignBundle(await verifyDelivery(bytes, ref, 'catalog'), expected, assertListed)
}

/**
 * Apply an administrator catalog's revocation flags to the installed tools it
 * lists, whatever their source; tools the catalog does not list are left
 * alone. A revoked tool loses its launchers and skill; a command already
 * running finishes. Returns the ids whose flag changed.
 */
export async function applyCatalogRevocations(flags: Record<string, boolean>): Promise<string[]> {
  const cliStore = getStore()
  if (!cliStore) return []
  await prepareCliTools()
  const state = await cliStore.readState()
  const changed: string[] = []
  for (const [id, revoked] of Object.entries(flags)) {
    const tool = state.tools[id]
    if (!tool || tool.revoked === revoked) continue
    await cliStore.setRevoked(id, revoked)
    changed.push(id)
  }
  return changed
}

/**
 * Apply revocation, delisting, withdrawal and delivery status from a freshly
 * read catalog (see `CliToolStore.applyCatalogStatus`). Returns the ids
 * that changed. Call only with a catalog that was actually read.
 */
export async function applyCatalogStatus(catalog: CatalogToolStatus[]): Promise<string[]> {
  const cliStore = getStore()
  if (!cliStore) return []
  await prepareCliTools()
  return cliStore.applyCatalogStatus(catalog)
}

/** The installed tools as the management view shows them; does not wait for preparation (see `peekCliToolState`). */
export async function getCliToolsOverview(): Promise<CliToolsOverview> {
  const cliStore = getStore()
  const signature = await catalogSignatureMode()
  const peeked = await peekCliToolState()
  if (!cliStore || !peeked) return { available: false, tools: [], signature, deliveryFailures: [] }
  const { state, preparation } = peeked
  const skills = await cliStore.describeToolSkills(state)
  return {
    available: true,
    tools: buildToolViews(state, cliStore.launchedDirs(), skills),
    signature,
    deliveryFailures: deliveryFailureViews(state),
    ...(preparation ? { preparation } : {}),
  }
}

/** The usage guide of an installed tool's current version; null when it has none. */
export async function readCliToolGuide(id: string): Promise<CliToolGuide> {
  const cliStore = requireStore()
  void prepareCliTools()
  const state = await cliStore.readState()
  if (!state.tools[id]) throw new CliToolError('NOT_FOUND', `tool ${id} is not installed`)
  const guide = await cliStore.readToolGuide(state, id)
  return guide ? { guide: guide.text, truncated: guide.truncated } : { guide: null, truncated: false }
}

/**
 * Validate a user's package in staging and describe it, relative to what is
 * installed. Nothing is installed or executed.
 */
export async function previewUserPackage(archivePath: string): Promise<UserPackagePreview> {
  const cliStore = requireStore()
  await prepareCliTools()
  const preview = await cliStore.previewPackage(archivePath)
  const state = await cliStore.readState()
  const tool = state.tools[preview.id]
  assertToolOrigin(tool, 'user-import', preview.version)
  const same = tool?.versions[preview.version]
  const clashes: Record<string, 'tool' | 'path' | null> = {}
  for (const name of preview.commands) {
    const usedByTool = Object.entries(state.tools).some(([id, other]) =>
      id !== preview.id && other.current && other.versions[other.current]?.commands.some(c => c.name === name))
    clashes[name] = usedByTool ? 'tool' : commandOnPath(name, process.env.PATH ?? '', process.platform) ? 'path' : null
  }
  return {
    ...preview,
    existing: tool
      ? { current: tool.current, currentSource: tool.current ? tool.versions[tool.current]?.source ?? null : null }
      : null,
    sameVersion: same ? (same.integrity === preview.integrity ? 'identical' : 'conflict') : null,
    clashes,
  }
}

/**
 * Import a user's package after they confirmed its preview. The archive must
 * still have the digest that was previewed. Managed and registered tools
 * cannot be replaced through this path.
 */
export async function importUserPackage(
  archivePath: string,
  request: { archiveSha256: string; makeCurrent: boolean },
): Promise<ImportResult> {
  const cliStore = requireStore()
  await prepareCliTools()
  return cliStore.importPackage(archivePath, {
    source: 'user-import',
    expectedArchiveSha256: request.archiveSha256,
    activate: request.makeCurrent,
  })
}

export async function setCliToolCurrent(
  id: string, version: string, delivery?: { expected: CliToolRecord; assertListed: () => void },
): Promise<boolean> {
  const cliStore = requireStore()
  await prepareCliTools()
  if (delivery) return cliStore.activateDelivery(id, version, delivery.expected, delivery.assertListed)
  await cliStore.activateVersion(id, version)
  return true
}

export async function setCliToolDisabled(id: string, disabled: boolean): Promise<void> {
  const cliStore = requireStore()
  await prepareCliTools()
  await cliStore.setDisabled(id, disabled)
}

export async function removeCliToolVersion(id: string, version: string): Promise<{ deferred: boolean }> {
  const cliStore = requireStore()
  await prepareCliTools()
  return cliStore.removeVersion(id, version)
}

export async function restoreCliToolPreset(id: string, snapshot: string): Promise<void> {
  const cliStore = requireStore()
  await prepareCliTools()
  return cliStore.restorePreset(id, snapshot)
}

export async function removeCliTool(id: string): Promise<{ deferred: number }> {
  const cliStore = requireStore()
  await prepareCliTools()
  const result = await cliStore.removeTool(id)
  for (const request of installing.get(id) ?? []) request.abort()
  return result
}

/** False means obsolete. Pass null for transient errors to check the snapshot without persisting a refusal. */
export async function recordCliDeliveryFailure(
  id: string,
  version: string,
  failure: { bundle: string; code: CliToolErrorCode; name?: string } | null,
  expected?: CliToolRecord | null,
  isCurrent?: () => boolean,
): Promise<boolean> {
  const cliStore = requireStore()
  await prepareCliTools()
  return cliStore.recordDeliveryFailure(id, version, failure, expected, isCurrent)
}

export async function registerExternalProgram(request: RegisterExternalOptions): Promise<{ id: string; current: string | null }> {
  const cliStore = requireStore()
  await prepareCliTools()
  return cliStore.registerExternal(request)
}

export async function reconfirmExternalProgram(id: string): Promise<void> {
  const cliStore = requireStore()
  await prepareCliTools()
  await cliStore.reconfirmExternal(id)
}
