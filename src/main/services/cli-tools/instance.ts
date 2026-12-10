/** The process's one `CliToolStore`, its current-tool change notifications, the in-memory tool snapshot and preparation progress. */

import { Emitter } from '../../platform/event'
import { CliToolStore } from './store'
import { toolBlock } from './state'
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
let usableTools: ReadonlySet<string> = new Set()
let snapshotPrepared = false
let preparing: Record<string, CliToolPreparationStep> = {}
let preparingNames: Record<string, string> = {}
let importingPresets = false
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
  return usableTools.has(toolId)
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
  importingPresets = false
  preparationChanged.fire()
}

/** Fires when a bundled tool starts or finishes installing during preparation, and when preparation settles. */
export const onDidChangePreparation = preparationChanged.event

/** Where preparation stands, from memory; null once it has settled. */
export function peekCliToolPreparation(): CliToolsPreparation | null {
  if (snapshotPrepared) return null
  return {
    pending: { ...preparing },
    ...(Object.keys(preparingNames).length > 0 ? { names: { ...preparingNames } } : {}),
    ...(importingPresets ? { importing: true as const } : {}),
  }
}

/** A bundled tool the build names: its id and, when the build gives one, its display name. */
export interface CliToolPreparationTool {
  id: string
  displayName?: string
}

export function markPresetImportStarted(): void {
  if (snapshotPrepared || importingPresets) return
  importingPresets = true
  preparationChanged.fire()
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

export async function refreshToolSnapshot(): Promise<void> {
  const cliStore = getStore()
  if (!cliStore) return
  try {
    const state = await cliStore.readState()
    const next: OrganizationTool[] = []
    const usable = new Set<string>()
    for (const [toolId, tool] of Object.entries(state.tools).sort(([a], [b]) => a.localeCompare(b))) {
      const record = tool.current ? tool.versions[tool.current] : undefined
      if (toolBlock(tool) !== null || !record) continue
      usable.add(toolId)
      if (record.source !== 'preset' && record.source !== 'catalog') continue
      const install = await cliStore.readInstallRecord(toolId)
      if (!install?.skill || install.installId !== tool.installId) continue
      next.push({ toolId, name: record.name ?? toolId, skillName: install.skill.name })
    }
    organizationTools = next
    usableTools = usable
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
    })
    store.onDidChangeCurrentTools(revision => {
      void refreshToolSnapshot()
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
