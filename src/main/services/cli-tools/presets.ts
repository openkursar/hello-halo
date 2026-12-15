/** Import of the tools the build ships in its preset directory, and when a bundled version becomes current. */

import { existsSync, promises as fsp } from 'fs'
import { join } from 'path'
import type { CliToolStore } from './store'
import type { ImportResult } from './importer'
import { EXTERNAL_VERSION, type CliToolState } from './state'
import { CliToolError, isCliToolError } from './contract/errors'
import { orderSemver } from '../../../shared/semver'
import { PRESET_CATALOG_FILE, readPresetCatalog, type PresetCatalog } from './contract/preset-catalog'
import { BUNDLE_MAX_BYTES, type BundleReference } from './contract/bundle'
import { TRUSTED_KEYS_FILE } from './contract/signature'
import { importBundleBytes } from './delivery'
import type { CliToolPreparationStep } from '../../../shared/types/cli-tools'
import type { CliToolPreparationTool } from './instance'

export async function shipsPresets(presetDir: string | null): Promise<boolean> {
  if (!presetDir || !existsSync(presetDir)) return false
  return (await fsp.readdir(presetDir)).some(isPresetPackage)
}

function isPresetPackage(name: string): boolean {
  return name.endsWith('.hcli') || name.endsWith('.zip')
}

interface PresetStamp {
  files: Array<{ name: string; size: number; mtimeMs: number }>
}

/**
 * Import what the build ships in its preset directory: delivery bundles
 * (`*.zip`), each checked against the build's catalog snapshot exactly as a
 * catalog download is, and plain `.hcli` packages, which carry no skill of
 * their own. A preset becomes current only when the tool has no current
 * version or its current version also came from a preset; a bundle further
 * needs to be newly installed and above the current version, so an older
 * build never takes back a version a newer one or the catalog set. An
 * unchanged preset directory is skipped by its stamp, so later launches
 * re-hash nothing. `onStep` follows each tool with no installed version that
 * the build catalog ships a bundle for and does not revoke, from its first
 * bundle to its last; an installed tool stays usable meanwhile, and a plain
 * package's id is unknown until it is read.
 */
export async function importPresets(
  cliStore: CliToolStore,
  presetDir: string,
  root: string,
  onStep: (tools: readonly CliToolPreparationTool[], step: CliToolPreparationStep | null) => void = () => undefined,
  onVerified: (ref: BundleReference) => void = () => undefined,
): Promise<void> {
  if (!existsSync(presetDir)) return
  const entries = await fsp.readdir(presetDir)
  const names = entries.filter(isPresetPackage).sort()
  if (names.length === 0) return
  const metadata = entries.filter(name => name === PRESET_CATALOG_FILE || name === TRUSTED_KEYS_FILE)
  const files: PresetStamp['files'] = []
  for (const name of [...names, ...metadata]) {
    const stat = await fsp.stat(join(presetDir, name))
    files.push({ name, size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) })
  }
  const stampFile = join(root, 'preset-stamp.json')
  const stamp = JSON.stringify({ files } satisfies PresetStamp)
  const previous = await fsp.readFile(stampFile, 'utf-8').catch(() => '')
  if (previous === stamp) return

  const started = Date.now()
  let failures = 0
  let catalog: PresetCatalog | undefined
  if (entries.includes(PRESET_CATALOG_FILE)) {
    try {
      catalog = await readPresetCatalog(join(presetDir, PRESET_CATALOG_FILE))
    } catch (err) {
      failures += 1
      console.error('[CliTools] Bundled CLI catalog unreadable; bundled bundles are not imported', {
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }
  const toolOf = (name: string) => name.endsWith('.zip') ? catalog?.bundle(name)?.id : undefined
  // An unreadable state fails each import below, which reports it.
  const installed = (await cliStore.readState().catch(() => null))?.tools ?? {}
  const arriving = new Map<string, CliToolPreparationTool>()
  const lastBundle = new Map<string, string>()
  for (const name of names) {
    const id = toolOf(name)
    if (!id || installed[id]?.current || catalog?.revoked(id)) continue
    const displayName = catalog?.displayName(id)
    arriving.set(id, displayName ? { id, displayName } : { id })
    lastBundle.set(id, name)
  }
  onStep([...arriving.values()], 'waiting')
  for (const name of names) {
    const id = toolOf(name)
    const pending = id ? arriving.get(id) : undefined
    if (pending) onStep([pending], 'installing')
    try {
      const state = await cliStore.readState()
      const bundled = name.endsWith('.zip')
      const result = bundled
        ? await importPresetBundle(cliStore, presetDir, name, catalog)
        : await cliStore.importPackage(join(presetDir, name), { source: 'preset', activate: false })
      const tool = (await cliStore.readState()).tools[result.id]
      const current = state.tools[result.id]?.current
      const canActivate = !tool?.revoked && !tool?.delisted && (!bundled || result.installed) &&
        (!current || (current !== EXTERNAL_VERSION && orderSemver(result.version, current) > 0))
      if (canActivate && shouldActivatePreset(state, result.id, result.version) && tool && tool.current !== result.version) {
        await cliStore.activateVersion(result.id, result.version)
      }
      const ref = bundled ? catalog?.bundle(name) : undefined
      if (ref) onVerified(ref)
    } catch (err) {
      failures += 1
      console.error('[CliTools] Bundled tool not imported; the installed versions are unchanged', {
        file: name,
        code: isCliToolError(err) ? err.code : 'UNEXPECTED',
        message: err instanceof Error ? err.message : String(err),
      })
    } finally {
      if (pending) onStep([pending], lastBundle.get(pending.id) === name ? null : 'waiting')
    }
  }
  // A failed preset is retried on the next launch.
  if (failures === 0) {
    await fsp.mkdir(root, { recursive: true })
    await fsp.writeFile(stampFile, stamp, 'utf-8')
  }
  console.log('[CliTools] Bundled tools checked', { packages: names.length, failures, ms: Date.now() - started })
}

async function importPresetBundle(
  cliStore: CliToolStore,
  presetDir: string,
  name: string,
  catalog: PresetCatalog | undefined,
): Promise<ImportResult> {
  const ref = catalog?.bundle(name)
  if (!ref) throw new CliToolError('PACKAGE_INVALID', 'bundled bundle is not named by the bundled CLI catalog')
  if (catalog!.revoked(ref.id)) throw new CliToolError('PACKAGE_INVALID', 'bundled CLI catalog marks this tool as revoked')
  return importBundleBytes(cliStore, await readFileWithin(join(presetDir, name), BUNDLE_MAX_BYTES), ref, 'preset', false)
}

async function readFileWithin(file: string, maxBytes: number): Promise<Buffer> {
  const stat = await fsp.stat(file)
  if (stat.size > maxBytes) throw new CliToolError('PACKAGE_INVALID', 'bundle exceeds its size limit')
  return fsp.readFile(file)
}

/**
 * Whether a bundled version may replace a tool's current version: when it has
 * none, when that also came from a preset, or when a newer build ships a
 * higher version of a tool the administrator delivers.
 */
export function shouldActivatePreset(stateBefore: CliToolState, toolId: string, version: string): boolean {
  const tool = stateBefore.tools[toolId]
  if (!tool?.current) return true
  const source = tool.versions[tool.current]?.source
  if (source === 'preset') return true
  return source === 'catalog' && tool.autoInstall === true && orderSemver(version, tool.current) > 0
}
