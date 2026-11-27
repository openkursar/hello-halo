/** The process's one `CliToolStore`, its current-tool change notifications and the organization tool snapshot. */

import { Emitter } from '../../platform/event'
import { CliToolStore } from './store'
import { toolBlock } from './state'
import { CliToolError } from './contract/errors'
import type { CliCredentialBinding } from './launchers/credentials'
import type { CliSupportFilesConfig } from './support-files'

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
  await refreshOrganizationTools()
}

/** Organization tools with an installed skill, from memory; empty until the store is prepared. */
export function peekOrganizationTools(): readonly OrganizationTool[] {
  return organizationTools
}

export async function refreshOrganizationTools(): Promise<void> {
  const cliStore = getStore()
  if (!cliStore) return
  try {
    const state = await cliStore.readState()
    const next: OrganizationTool[] = []
    for (const [toolId, tool] of Object.entries(state.tools).sort(([a], [b]) => a.localeCompare(b))) {
      const record = tool.current ? tool.versions[tool.current] : undefined
      if (toolBlock(tool) !== null || !record || (record.source !== 'preset' && record.source !== 'catalog')) continue
      const install = await cliStore.readInstallRecord(toolId)
      if (!install?.skill || install.installId !== tool.installId) continue
      next.push({ toolId, name: record.name ?? toolId, skillName: install.skill.name })
    }
    organizationTools = next
  } catch (err) {
    console.error('[CliTools] Organization tools could not be read', { message: err instanceof Error ? err.message : String(err) })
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
      void refreshOrganizationTools()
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
