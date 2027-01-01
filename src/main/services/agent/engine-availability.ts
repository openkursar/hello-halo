/**
 * Runnable engine discovery without importing engine implementations. Bundled
 * packages are immutable for the process lifetime; selected CC installations use
 * cc-runtime's stamped compatibility cache. Startup probes candidates in order
 * and stops at the first runnable engine, so default Halo never scans external tools.
 */

import { createHash } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import path from 'path'
import { app } from 'electron'
import { ENGINE_IDS, requiresLocalInstallation, type LocalEngineInstallation, type EngineId } from '../../../shared/types/engine'
import { hasExplicitCcSelection } from '../../../shared/types/cc-runtime'
import { DEFAULT_MAX_TURNS } from '../../../shared/constants/agent-limits'
import { getConfig, saveConfig } from '../../foundation/config.service'

export interface EngineAvailability {
  engineId: EngineId
  /** Whether the engine has a runnable module or selected external installation. */
  available: boolean
  /** Runtime version; empty string when the engine is absent. */
  version: string
  /** Short runtime build fingerprint; empty when unavailable or not hashable. */
  fingerprint: string
  /** Why the engine is unavailable, for logs and Settings. Not localized. */
  reason?: string
}

/**
 * npm package that carries each engine's runtime.
 *
 * Codex is absent here on purpose: its adapter (`./codex`) is bundled into the
 * main bundle and always imports successfully, so package presence says nothing
 * about whether the engine can run. Its real requirement is a selected external
 * installation checked through the runtime service's stamped cache.
 */
const ENGINE_PACKAGES: Record<Exclude<EngineId, 'codex' | 'dsh' | 'pi' | 'anthropic'>, string> = {
  halo: '@hello-halo/agent-sdk',
}

export const ALL_ENGINE_IDS: readonly EngineId[] = ENGINE_IDS

const probes = new Map<EngineId, Promise<EngineAvailability>>()

/**
 * Probe the given engines, every engine by default. Bundled files are cached for
 * the process lifetime; CC delegates cache invalidation to its runtime owner.
 */
export async function getEngineAvailability(
  engineIds: readonly EngineId[] = ALL_ENGINE_IDS,
  config?: ReturnType<typeof getConfig>,
): Promise<EngineAvailability[]> {
  // External installations can change while running; pi is the user's own
  // install like CC/Codex, so its probe re-runs instead of being cached for
  // the process lifetime. Bundled engines stay cached.
  const fresh = engineIds.filter(id => requiresLocalInstallation(id) || !probes.has(id))
  for (const engineId of fresh) probes.set(engineId,
    (engineId === 'codex' || engineId === 'anthropic') && engineIds.length > 1 ? readExternalStatus(engineId, config) : probeEngine(engineId, config))

  const results = await Promise.all(engineIds.map(id => probes.get(id)!))

  if (fresh.length > 0) {
    const summary = results
      .filter(r => fresh.includes(r.engineId))
      .map(r => `${r.engineId}=${r.available ? `${r.version || 'unknown'}${r.fingerprint ? `#${r.fingerprint}` : ''}` : 'missing'}`)
      .join(' ')
    console.log(`[SDK] Engine availability: ${summary}`)
  }
  return results
}

function probeEngine(engineId: EngineId, config?: ReturnType<typeof getConfig>): Promise<EngineAvailability> {
  if (engineId === 'anthropic') return probeCc(config)
  if (engineId === 'codex') return probeCodex(config)
  if (engineId === 'dsh') return probeDsh()
  if (engineId === 'pi') return probePi(config)
  return Promise.resolve(probePackageEngine(engineId))
}

// ============================================
// Probes
// ============================================

function probePackageEngine(engineId: Exclude<EngineId, 'codex' | 'dsh' | 'pi' | 'anthropic'>): EngineAvailability {
  const absent: EngineAvailability = { engineId, available: false, version: '', fingerprint: '' }

  const pkgDir = findPackageDir(ENGINE_PACKAGES[engineId])
  if (!pkgDir) return absent

  const manifest = readManifest(pkgDir)
  if (!manifest) return absent

  // A package directory with no loadable entry is the shape a broken build
  // produces (link present, dist never built) — treat it as absent so the
  // caller degrades instead of failing at import time.
  const entry = resolveEntryFile(pkgDir, manifest)
  if (!entry) return absent
  const native = probeHaloNative(pkgDir, manifest)
  if (!native) return { ...absent, reason: `The Halo SDK native runtime is missing or incompatible for ${process.platform}-${process.arch}` }

  return {
    engineId,
    available: true,
    version: typeof manifest.version === 'string' ? manifest.version : '',
    fingerprint: native,
  }
}

function probeHaloNative(pkgDir: string, manifest: Record<string, unknown>): string | null {
  const exported = (manifest.exports as Record<string, unknown> | undefined)?.['./native']
  const entry = typeof exported === 'string' ? exported
    : exported && typeof exported === 'object' ? (exported as Record<string, unknown>).import : undefined
  if (typeof entry !== 'string' || !existsSync(path.join(pkgDir, entry))) return null
  if (!existsSync(path.join(pkgDir, 'dist/native/binding.js'))) return null
  try {
    const build = JSON.parse(readFileSync(path.join(pkgDir, 'dist/native/build-info.json'), 'utf8')) as {
      implementation?: unknown; abiVersion?: unknown; buildId?: unknown
      artifacts?: Array<{ platform?: string; filename?: string }>
    }
    const platform = `${process.platform}-${process.arch}`
    const filename = `halo-sdk.${platform}.node`
    if (build.implementation !== 'rust' || build.abiVersion !== 1 ||
        typeof build.buildId !== 'string' || !/^[a-f0-9]{64}$/.test(build.buildId) ||
        !Array.isArray(build.artifacts) || !build.artifacts.some(item => item.platform === platform && item.filename === filename)) return null
    const binary = path.join(pkgDir, 'dist/native', filename).replace(/\.asar([/\\])/, '.asar.unpacked$1')
    return existsSync(binary) ? build.buildId.slice(0, 12) : null
  } catch (error) {
    console.warn('[SDK] Halo native build metadata could not be read:', (error as Error).message)
    return null
  }
}

async function probeCc(snapshot?: ReturnType<typeof getConfig>): Promise<EngineAvailability> {
  try {
    const config = snapshot ?? getConfig()
    if (!hasExplicitCcSelection(config.agent?.ccRuntime, config.aiSources)) {
      return { engineId: 'anthropic', available: false, version: '', fingerprint: '', reason: 'No Claude Code installation is explicitly selected. Select an installation once in the Halo desktop app under Settings > Advanced, even if the same installation is already listed. Your history and engine choice are kept.' }
    }
    const { resolveCcRuntimeLaunch } = await import('../cc-runtime')
    const launch = await resolveCcRuntimeLaunch()
    return { engineId: 'anthropic', available: launch !== null, version: launch?.version ?? '', fingerprint: '',
      ...(launch ? {} : { reason: 'No compatible Claude Code installation is selected' }) }
  } catch (error) {
    console.warn('[SDK] Selected CC installation probe failed:', error)
    return { engineId: 'anthropic', available: false, version: '', fingerprint: '', reason: 'The selected Claude Code installation could not be checked' }
  }
}

async function readExternalStatus(engineId: 'anthropic' | 'codex', snapshot?: ReturnType<typeof getConfig>): Promise<EngineAvailability> {
  const config = snapshot ?? getConfig()
  if (engineId === 'anthropic' && !hasExplicitCcSelection(config.agent?.ccRuntime, config.aiSources)) {
    return probeCc(config)
  }
  if (engineId === 'codex' && !config.agent?.codexRuntime?.selectedPath) return { engineId, available: false, version: '', fingerprint: '', reason: 'No compatible Codex installation is selected' }
  const { getExternalRuntimeStatus } = await import('../external-runtime')
  const { selected } = await getExternalRuntimeStatus(engineId)
  return {
    engineId,
    available: selected?.compatibility === 'compatible' || selected?.compatibility === 'verified',
    version: selected?.version ?? '',
    fingerprint: '',
    ...(!selected ? { reason: engineId === 'codex' ? 'No compatible Codex installation is selected' : 'No compatible Claude Code installation is selected' } : {}),
  }
}

async function probeCodex(snapshot?: ReturnType<typeof getConfig>): Promise<EngineAvailability> {
  const absent: EngineAvailability = { engineId: 'codex', available: false, version: '', fingerprint: '', reason: 'No compatible Codex installation is selected' }
  if (!(snapshot ?? getConfig()).agent?.codexRuntime?.selectedPath) return absent
  try {
    const { resolveExternalRuntimeLaunch } = await import('../external-runtime')
    const launch = await resolveExternalRuntimeLaunch('codex')
    return launch ? { engineId: 'codex', available: true, version: launch.version, fingerprint: '' } : absent
  } catch (error) {
    console.warn('[SDK] Selected Codex installation probe failed:', (error as Error).message)
    return absent
  }
}

async function probeDsh(): Promise<EngineAvailability> {
  const absent = (reason: string): EngineAvailability =>
    ({ engineId: 'dsh', available: false, version: '', fingerprint: '', reason })

  // Asking the module that launches the engine, rather than re-deriving the
  // path here, is what keeps the probe from reporting an engine the launcher
  // cannot find (or the reverse).
  let resolver: typeof import('./dsh/runtime')
  try {
    resolver = await import('./dsh/runtime')
  } catch (error) {
    console.warn('[SDK] dsh availability probe failed:', (error as Error).message)
    return absent('the dsh adapter failed to load')
  }
  const { describeMinNodeVersion, resolveDshInterpreter, resolveDshRuntime } = resolver

  const runtime = resolveDshRuntime()
  if (!runtime) {
    return absent('the dsh runtime bundle (resources/dsh-runtime) did not ship in this build')
  }

  if (!resolveDshInterpreter()) {
    return absent(
      `the dsh runtime needs Node >= ${describeMinNodeVersion()}; this build's Electron bundles ` +
      `${process.versions.node} and no newer "node" was found on PATH`
    )
  }

  return {
    engineId: 'dsh',
    available: true,
    version: runtime.version,
    fingerprint: fingerprintFile(runtime.entryPath),
  }
}

/** Scan only on an explicit desktop action. Selection never changes the default engine. */
export async function scanLocalEngine(): Promise<string[]> {
  const { findPiInstallations } = await import('./pi/resolve')
  return findPiInstallations()
}

export class PiConnectionPersistError extends Error {
  constructor(options?: ErrorOptions) {
    super('Could not save the Pi installation because the Halo configuration file could not be updated', options)
    this.name = 'PiConnectionPersistError'
  }
}

let selectionRevision = 0

export async function connectLocalEngine(executable: string): Promise<LocalEngineInstallation> {
  const revision = ++selectionRevision
  const { checkPiInstallation } = await import('./pi/resolve')
  const selected = await checkPiInstallation(executable)
  if (!selected || revision !== selectionRevision) throw new Error('Installation could not be verified')
  const agent = getConfig().agent
  try {
    saveConfig({ agent: { maxTurns: DEFAULT_MAX_TURNS, ...agent, piRuntime: selected } })
    // saveConfig skips the write when config.json is unreadable; getConfig()
    // re-reads disk so a skipped write is never reported as a connection.
    const persisted = getConfig().agent?.piRuntime
    if (persisted?.selectedPath !== selected.selectedPath || persisted.stamp !== selected.stamp) {
      throw new PiConnectionPersistError()
    }
  } catch (error) {
    if (error instanceof PiConnectionPersistError) throw error
    throw new PiConnectionPersistError({ cause: error })
  }
  return selected
}

async function probePi(snapshot?: ReturnType<typeof getConfig>): Promise<EngineAvailability> {
  const absent = { engineId: 'pi', available: false, version: '', fingerprint: '' } as const
  const selected = (snapshot ?? getConfig()).agent?.piRuntime
  if (!selected) return { ...absent, reason: 'Connect a local Pi installation in Settings' }
  const { selectedPiExecutable } = await import('./pi/resolve')
  if (!await selectedPiExecutable(selected)) {
    return { ...absent, reason: 'The selected Pi installation changed or moved. Reconnect it in Settings.' }
  }
  return { engineId: 'pi', available: true, version: selected.version, fingerprint: '' }
}

// ============================================
// Filesystem helpers
// ============================================

/**
 * Directories that may hold node_modules for this process, mirroring the
 * resolution order in sdk-config.ts: packaged asar, unpacked sidecar, and the
 * out/main layout an E2E build produces. `app.getAppPath()` already resolves to
 * the project root in development, so no cwd fallback is needed — and cwd is
 * arbitrary for an installed app, which would make the probe non-deterministic.
 */
function nodeModulesRoots(): string[] {
  const roots: string[] = []

  try {
    const appPath = app.getAppPath()
    roots.push(path.join(appPath, 'node_modules'))
    // E2E build mode resolves getAppPath() to out/main; project root is two up.
    roots.push(path.join(appPath, '..', '..', 'node_modules'))
  } catch {
    // `app` is unavailable outside an Electron main process (unit tests).
  }

  if (process.resourcesPath) {
    roots.push(path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules'))
  }

  return [...new Set(roots)]
}

function findPackageDir(packageId: string): string | null {
  for (const root of nodeModulesRoots()) {
    const dir = path.join(root, ...packageId.split('/'))
    if (existsSync(path.join(dir, 'package.json'))) return dir
  }
  return null
}

function readManifest(pkgDir: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf-8')) as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * First entry candidate that exists on disk, or null when none does.
 * Handles the `exports` map (string or conditions object), then the legacy
 * `main` / `module` fields, then the CommonJS default.
 */
function resolveEntryFile(pkgDir: string, manifest: Record<string, unknown>): string | null {
  const candidates: string[] = []

  const root = (manifest.exports as Record<string, unknown> | undefined)?.['.']
  if (typeof root === 'string') {
    candidates.push(root)
  } else if (root && typeof root === 'object') {
    for (const condition of ['import', 'module', 'default', 'require', 'node']) {
      const value = (root as Record<string, unknown>)[condition]
      if (typeof value === 'string') candidates.push(value)
    }
  }

  for (const field of ['main', 'module']) {
    const value = manifest[field]
    if (typeof value === 'string') candidates.push(value)
  }
  candidates.push('index.js')

  for (const candidate of candidates) {
    const resolved = path.join(pkgDir, candidate)
    if (existsSync(resolved)) return resolved
  }
  return null
}

/**
 * Short content hash of an engine entry file.
 *
 * Runs once per engine per process and only on the entry file (hundreds of KB
 * for the shipped SDKs), so it stays inside the noise of the SDK import it
 * accompanies. Failures degrade to an empty fingerprint rather than blocking
 * engine selection.
 */
function fingerprintFile(filePath: string): string {
  try {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex').slice(0, 12)
  } catch {
    return ''
  }
}
