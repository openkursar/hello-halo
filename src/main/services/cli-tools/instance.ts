/** The process's one `CliToolStore`, its current-tool change notifications, the in-memory tool snapshot and preparation progress. */

import { Emitter } from '../../platform/event'
import { CliToolStore } from './store'
import { currentToolRecords, type CliToolState } from './state'
import { CliToolError } from './contract/errors'
import type { CliCredentialBinding } from './launchers/credentials'
import type { CliSupportFilesConfig } from './support-files'
import type { CliToolPreparationStep, CliToolsPreparation } from '../../../shared/types/cli-tools'

export interface CliToolsHostOptions {
  /** Store root, e.g. `<userData>/cli`. */
  root: string
  /** Executable launched as Node. */
  runtimePath: string
  /** Directory of the delivery bundles (and plain `.hcli` packages) shipped with the build; null when it has none. */
  presetDir: string | null
  /** Tools whose process receives a host-held credential; supplied by the caller, never read here. */
  credentialBindings?: CliCredentialBinding[]
  supportFiles?: CliSupportFilesConfig
}

/** A usable tool an organization supplied (bundled or delivered) whose skill is installed. */
export interface OrganizationTool {
  toolId: string
  name: string
  skillName: string
}

let options: CliToolsHostOptions | null = null
let store: CliToolStore | null = null
const currentToolsChanged = new Emitter<string>()
let currentToolBatchDepth = 0
let batchedRevision: string | undefined
let organizationTools: readonly OrganizationTool[] = []
let usableTools: ReadonlyMap<string, string | undefined> | undefined
let snapshotGeneration = 0
let snapshotPrepared = false
let preparing: Record<string, CliToolPreparationStep> = {}
let preparingNames: Record<string, string> = {}
const preparationChanged = new Emitter<void>()

/** Fires after a committed change to the current usable tool set. */
export const onDidChangeCurrentTools = currentToolsChanged.event

/** Publish one current-set notification for a catalog delivery pass. */
export async function batchCurrentToolChanges<T>(task: () => Promise<T>): Promise<T> {
  currentToolBatchDepth += 1
  try {
    return await task()
  } finally {
    if (--currentToolBatchDepth === 0 && batchedRevision !== undefined) {
      const revision = batchedRevision
      batchedRevision = undefined
      currentToolsChanged.fire(revision)
    }
  }
}

export function getPreparedCurrentToolsRevision(): string | undefined {
  return store?.preparedCurrentToolsRevision
}

export function readCurrentToolSkills() {
  return getStore()?.readCurrentToolSkills()
}

/**
 * Record in a tool's installation where its skill went, or that it has none
 * (the skill could not be installed or was given up to the user). Also
 * refreshes the organization tools the agent is told about.
 */
export async function recordCliToolSkill(toolId: string, installId: string, skill: { name: string; path: string } | null): Promise<void> {
  const cliStore = getStore()
  if (!cliStore) return
  try {
    await cliStore.recordSkillLocation(toolId, installId, skill)
  } catch (err) {
    console.error('[CliTools] Skill location not recorded', { tool: toolId, message: err instanceof Error ? err.message : String(err) })
  }
  await refreshToolSnapshot()
}

/** Organization tools with an installed skill, from memory; empty until the store is prepared. */
export function peekOrganizationTools(): readonly OrganizationTool[] {
  return organizationTools
}

/** Whether a tool is installed and usable now, from memory; false until the store is prepared. */
export function isCliToolUsable(toolId: string): boolean {
  return usableTools?.has(toolId) ?? false
}

/** Keep existing skills during cold preparation; once known, only the current installation may supply one. */
export function isToolSkillCurrent(toolId: string, installId?: string): boolean {
  if (!usableTools) return !snapshotPrepared
  return installId === undefined ? usableTools.has(toolId) : usableTools.get(toolId) === installId
}

/**
 * Whether the usable tools above are known: true once this process's
 * preparation has settled, whether it prepared, found nothing to prepare or failed.
 */
export function isCliToolSnapshotPrepared(): boolean {
  return snapshotPrepared
}

export function markCliToolSnapshotPrepared(): void {
  snapshotPrepared = true
  preparing = {}
  preparingNames = {}
  preparationChanged.fire()
}

/** Fires when a bundled tool starts or finishes installing during preparation, and when preparation settles. */
export const onDidChangePreparation = preparationChanged.event

/** Where preparation stands, from memory; null once it has settled. */
export function peekCliToolPreparation(): CliToolsPreparation | null {
  if (snapshotPrepared) return null
  return Object.keys(preparingNames).length > 0
    ? { pending: { ...preparing }, names: { ...preparingNames } }
    : { pending: { ...preparing } }
}

/** A bundled tool being installed. */
export interface CliToolPreparationTool {
  id: string
  displayName?: string
}

export function setPreparationStep(tools: readonly CliToolPreparationTool[], step: CliToolPreparationStep | null): void {
  if (snapshotPrepared) return
  let changed = false
  for (const { id, displayName } of tools) {
    if (preparing[id] === step || (step === null && !(id in preparing))) continue
    if (step) {
      preparing[id] = step
      if (displayName) preparingNames[id] = displayName
    } else {
      delete preparing[id]
      delete preparingNames[id]
    }
    changed = true
  }
  if (changed) preparationChanged.fire()
}

export async function refreshToolSnapshot(committed?: CliToolState): Promise<void> {
  const cliStore = getStore()
  if (!cliStore) return
  const generation = ++snapshotGeneration
  try {
    const state = committed ?? await cliStore.readState()
    if (generation !== snapshotGeneration) return
    const current = currentToolRecords(state)
    const usable = new Map(current.map(({ id, tool }) => [id, tool.installId]))
    organizationTools = organizationTools.filter(({ toolId }) => usable.has(toolId) && usable.get(toolId) === usableTools?.get(toolId))
    usableTools = usable
    const next: OrganizationTool[] = []
    for (const { id: toolId, tool, record } of current) {
      if (record.nativePlatform || (record.source !== 'preset' && record.source !== 'catalog')) continue
      const install = await cliStore.readInstallRecord(toolId)
      if (generation !== snapshotGeneration) return
      if (!install?.skill || install.installId !== tool.installId) continue
      next.push({ toolId, name: record.name ?? toolId, skillName: install.skill.name })
    }
    organizationTools = next
  } catch (err) {
    console.error('[CliTools] Tool snapshot could not be read', { message: err instanceof Error ? err.message : String(err) })
  }
}

export function initCliTools(hostOptions: CliToolsHostOptions): void {
  options = hostOptions
}

export function getHostOptions(): CliToolsHostOptions | null {
  return options
}

export function getStore(): CliToolStore | null {
  if (!options) return null
  if (!store) {
    store = new CliToolStore({
      root: options.root,
      runtimePath: options.runtimePath,
      runtimeNodeVersion: process.versions.node,
      credentialBindings: options.credentialBindings,
      supportFiles: options.supportFiles,
      onSelectionCommitted: state => { void refreshToolSnapshot(state) },
    })
    store.onDidChangeCurrentTools(revision => {
      if (currentToolBatchDepth > 0) batchedRevision = revision
      else currentToolsChanged.fire(revision)
    })
  }
  return store
}

export function requireStore(): CliToolStore {
  const cliStore = getStore()
  if (!cliStore) throw new CliToolError('RUNTIME_MISSING', 'the CLI tool store is not available in this process')
  return cliStore
}
