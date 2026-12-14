/**
 * Keeping this device in step with the CLI catalog: when to read it, and the
 * delivery pass that installs the tools it marks `autoInstall`.
 *
 * Nothing here runs unless the primary source offers a catalog (its
 * handshake declares command-line tools). Then reads are asked for by events
 * (startup, window focus, wake, the tools page) plus an hourly backstop; a
 * RefreshSchedule decides which of them reach the network. The focus and wake
 * watchers and the backstop are attached while a catalog is offered, and also
 * while the handshake cannot be read (offline at launch), which then counts
 * as a failed read and backs off until the store answers either way. The
 * user's "Sync" ignores freshness. Every read
 * applies revocation, withdrawal, delisting and administrator texts (see
 * cli-catalog.ts), then delivers.
 *
 * Delivery picks, per tool, the highest listed version this device supports
 * and installs it when it is above every usable installed version, one tool
 * at a time. It never downgrades, except that a withdrawn current version
 * falls back to the highest remaining one (usually the copy shipped with
 * Halo). A current version the user imported or registered is left alone.
 * Partner tools are never installed here.
 *
 * Every tool's current preset or catalog version also follows its listed
 * bundle: when the catalog names a bundle this version has not taken (a new
 * skill, a new signing key, or a version installed before bundles), that
 * bundle is fetched and, its CLI content being the same, only the skill
 * changes. A bundle that fails its checks is remembered and not tried again
 * by background reads while the catalog lists the same bundle; the user's
 * "Sync" tries it once more. A network fault is retried at the next read.
 *
 * See DESIGN.md §3.13.
 */

import {
  EXTERNAL_VERSION,
  batchCurrentToolChanges,
  isCliToolError,
  readCliToolState,
  recordCliDeliveryFailure,
  setCliToolCurrent,
  type CliToolErrorCode,
  type CliToolRecord,
  type CliToolState,
} from '../../services/cli-tools'
import { RefreshSchedule, startRefreshBackstop, watchAppSignals } from '../../platform/refresh'
import { orderSemver } from '../../../shared/semver'
import type { CliCatalogSyncResult } from '../../../shared/store/store-types'
import {
  applyStatus,
  downloadAndInstall,
  downloadAndRealign,
  cliCatalogOffered,
  installableHere,
  loadCatalog,
  type CatalogToolRecord,
} from './cli-catalog'
import type { CliToolsOffer } from './server-features'

export type CliCatalogTrigger = 'startup' | 'focus' | 'resume' | 'page' | 'backstop'

export const CLI_CATALOG_FRESH_MS = 15 * 60_000
export const CLI_CATALOG_RETRY_MS = 2 * 60_000
export const CLI_CATALOG_MAX_RETRY_MS = 60 * 60_000
const BACKSTOP_MS = 60 * 60_000
const BACKSTOP_JITTER_MS = 3 * 60_000

/** A successful read stays fresh; a failed one backs off, doubling up to an hour. */
const TIMING = { freshMs: CLI_CATALOG_FRESH_MS, retryMs: CLI_CATALOG_RETRY_MS, maxRetryMs: CLI_CATALOG_MAX_RETRY_MS }

/** Package refusals that would repeat on every attempt; anything else is retried. */
const PERMANENT_REFUSALS = new Set<CliToolErrorCode>([
  'PACKAGE_INVALID', 'MANIFEST_INVALID', 'DIGEST_MISMATCH', 'PATH_UNSAFE', 'PLATFORM_UNSUPPORTED',
  'NATIVE_NOT_ALLOWED', 'RUNTIME_KIND_UNSUPPORTED', 'RUNTIME_VERSION_UNSUPPORTED', 'VERSION_CONFLICT',
  'SIGNATURE_MISSING', 'SIGNATURE_INVALID',
])

/** `realign` takes the listed bundle of the version already current. */
export type DeliveryStep = { action: 'install' | 'activate' | 'realign'; version: string }

function highest(versions: string[]): string | undefined {
  return [...versions].sort(orderSemver).pop()
}

type DeliveryFailures = CliToolState['deliveryFailures']

function refused(tool: CatalogToolRecord, entry: CatalogToolRecord['versions'][number], failures: DeliveryFailures): boolean {
  return failures?.[`${tool.id}@${entry.view.version}`]?.bundle === entry.bundle.sha256
}

/**
 * Whether the current version should take its listed bundle: it came from the
 * build or the catalog, the catalog still lists it, and the bundle differs
 * from the one it last took. Pure, exported for tests.
 */
export function planRealign(
  tool: CatalogToolRecord,
  installed: CliToolRecord | undefined,
  failures: DeliveryFailures,
): DeliveryStep | null {
  const version = installed?.current
  const record = version ? installed!.versions[version] : undefined
  if (!version || !record || (record.source !== 'preset' && record.source !== 'catalog')) return null
  const entry = tool.versions.find(v => v.view.version === version)
  if (!entry || refused(tool, entry, failures) || record.bundle?.sha256 === entry.bundle.sha256) return null
  return { action: 'realign', version }
}

/** What the delivery pass should do for one `autoInstall` tool; pure, exported for tests. */
export function planDelivery(
  tool: CatalogToolRecord,
  installed: CliToolRecord | undefined,
  failures: DeliveryFailures,
  nodeVersion: string,
): DeliveryStep | null {
  // A retained auto-install flag must never opt a device into native delivery.
  const candidates = tool.versions.filter(v => !v.bundle.nativePlatform && installableHere(v.view, nodeVersion) && !refused(tool, v, failures))
  const best = highest(candidates.map(v => v.view.version))
  if (!installed) return best ? { action: 'install', version: best } : null

  const current = installed.current ? installed.versions[installed.current] : undefined
  if (current && current.source !== 'preset' && current.source !== 'catalog') return null
  const usable = Object.entries(installed.versions)
    .filter(([version, r]) => version !== EXTERNAL_VERSION &&
      (r.source === 'preset' || (r.source === 'catalog' && !r.withdrawn)))
    .map(([version]) => version)
  const target = highest(best ? [...usable, best] : usable)
  if (!target) return null
  if (!installed.versions[target]) return { action: 'install', version: target }
  const fallBack = !current || (current.source === 'catalog' && current.withdrawn === true)
  if (fallBack && target !== installed.current) return { action: 'activate', version: target }
  return planRealign(tool, installed, failures)
}

function failureCode(error: unknown): CliToolErrorCode | null {
  return isCliToolError(error) && PERMANENT_REFUSALS.has(error.code) ? error.code : null
}

function describe(error: unknown): string {
  if (isCliToolError(error)) return error.code
  return error instanceof Error ? error.message : String(error)
}

async function deliver(
  source: string,
  tools: CatalogToolRecord[],
  state: CliToolState,
  result: CliCatalogSyncResult,
  retryRefused: boolean,
): Promise<void> {
  for (const tool of tools) {
    if (tool.revoked) continue
    const failures = retryRefused ? undefined : state.deliveryFailures
    // With every delivered version withdrawn the catalog drops the mark; the
    // device keeps it (applyCatalogStatus) so the fallback below still runs.
    const step = tool.autoInstall || state.tools[tool.id]?.autoInstall
      ? planDelivery(tool, state.tools[tool.id], failures, process.versions.node)
      : planRealign(tool, state.tools[tool.id], failures)
    if (!step) continue
    const label = `${tool.id}@${step.version}`
    try {
      if (step.action === 'activate') {
        await setCliToolCurrent(tool.id, step.version)
        console.log('[CliCatalog] Withdrawn version replaced', { tool: label })
        result.changed += 1
        continue
      }
      const entry = tool.versions.find(v => v.view.version === step.version)!
      if (step.action === 'realign') {
        if (await downloadAndRealign(entry, source, state.tools[tool.id])) {
          result.changed += 1
          console.log('[CliCatalog] Installed version took its current bundle', { tool: label, revision: entry.bundle.revision })
        }
        continue
      }
      await downloadAndInstall(entry, source)
      result.installed.push({ id: tool.id, version: step.version })
      console.log('[CliCatalog] Delivered version installed', { tool: label, revision: entry.bundle.revision })
    } catch (error) {
      const code = failureCode(error)
      const entry = tool.versions.find(v => v.view.version === step.version)
      if (code && entry) {
        const recorded = await recordCliDeliveryFailure(tool.id, step.version, {
          bundle: entry.bundle.sha256, code, ...(tool.displayName !== tool.id ? { name: tool.displayName } : {}),
        }, step.action === 'realign' ? state.tools[tool.id] : undefined)
        if (!recorded) continue
      } else console.warn('[CliCatalog] Delivered version not installed; retried at the next sync', { tool: label, reason: describe(error) })
      result.failed.push({ id: tool.id, version: step.version })
    }
  }
}

async function syncOnce(retryRefused: boolean): Promise<CliCatalogSyncResult> {
  const result: CliCatalogSyncResult = { installed: [], failed: [], changed: 0, updates: 0 }
  const loaded = await loadCatalog()
  if (!loaded) return result
  const changed = new Set(loaded.changed)
  const before = await readCliToolState()
  if (!before) return result
  await deliver(loaded.source, loaded.tools, before, result, retryRefused)
  // New versions get their flags now, not at the next read.
  if (result.installed.length > 0) for (const id of await applyStatus(loaded.source)) changed.add(id)
  for (const item of result.installed) changed.add(item.id)
  result.changed += changed.size
  const after = await readCliToolState()
  result.updates = Object.values(after?.tools ?? {}).filter(t => t.catalogUpdate && !t.autoInstall).length
  return result
}

const schedule = new RefreshSchedule(TIMING)
let stopFreshness: (() => void) | null = null
let stopped = false

function run(retryRefused = false): Promise<CliCatalogSyncResult> {
  return schedule.run(() => batchCurrentToolChanges(() => syncOnce(retryRefused)))
}

/**
 * Attach the focus and wake watchers and the hourly backstop (for machines
 * whose window rarely gains focus, such as one that only runs scheduled
 * digital humans) unless the store says it offers no catalog; detach them
 * once it does.
 */
function followOffer(offer: CliToolsOffer): void {
  const offered = offer !== 'not-offered'
  if (offered && !stopFreshness && !stopped) {
    const stopSignals = watchAppSignals(signal => void requestCliCatalogSync(signal))
    const stopBackstop = startRefreshBackstop(BACKSTOP_MS, BACKSTOP_JITTER_MS, () => void requestCliCatalogSync('backstop'))
    stopFreshness = () => {
      stopSignals()
      stopBackstop()
    }
  } else if (!offered && stopFreshness) {
    stopFreshness()
    stopFreshness = null
  }
}

/**
 * Read the catalog now if one is offered and it is due. Null when nothing was
 * read: no catalog offered, or still fresh. Never throws; failures are logged
 * and back off.
 */
export async function requestCliCatalogSync(trigger: CliCatalogTrigger): Promise<CliCatalogSyncResult | null> {
  const offer = await cliCatalogOffered()
  followOffer(offer)
  if (offer === 'not-offered') return null
  if (!schedule.running && !schedule.isDue()) return null
  if (offer === 'unknown') {
    if (schedule.running) return null
    schedule.failed()
    console.warn('[CliCatalog] Store handshake unreadable; will ask again', { trigger })
    return null
  }
  try {
    return await run()
  } catch (error) {
    console.warn('[CliCatalog] Sync failed; installed tools unchanged', { trigger, reason: describe(error) })
    return null
  }
}

/**
 * The user's "Sync": reads the catalog regardless of freshness, tries refused
 * deliveries once more (a corrupted transfer looks like a bad package), and
 * reports the outcome, or throws.
 */
export async function syncCliCatalogNow(): Promise<CliCatalogSyncResult> {
  const offer = await cliCatalogOffered()
  followOffer(offer)
  if (offer === 'not-offered') return { installed: [], failed: [], changed: 0, updates: 0 }
  if (offer === 'unknown') throw new Error('The store could not be reached')
  while (schedule.running) await schedule.running.catch(() => undefined)
  return run(true)
}

/**
 * The launch read. Unless the store says it offers no catalog, it also starts
 * keeping the device in step (see `followOffer`); otherwise nothing stays behind.
 */
export function startCliCatalogSync(): Promise<CliCatalogSyncResult | null> {
  stopped = false
  return requestCliCatalogSync('startup')
}

/** Detach every watcher and timer; reads asked for afterwards attach none. */
export function stopCliCatalogSync(): void {
  stopped = true
  stopFreshness?.()
  stopFreshness = null
}
