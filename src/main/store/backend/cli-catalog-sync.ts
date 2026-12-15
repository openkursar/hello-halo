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
 * Once installed, managed tools follow the catalog's target in either direction,
 * including revisions of the same version. Only an administrator-delivered
 * built-in tool may be installed for the first time here. User packages and
 * registered programs are never taken over.
 * A bundle that fails its checks is remembered and not tried again
 * by background reads while the catalog lists the same bundle; the user's
 * "Sync" tries it once more. A network fault is retried at the next read.
 *
 * See DESIGN.md §3.13.
 */

import {
  batchCurrentToolChanges,
  catalogSignatureMode,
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
  assertCatalogTarget,
  downloadAndRealign,
  isCatalogTarget,
  cliCatalogOffered,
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

export type DeliveryStep = { action: 'install' | 'activate' | 'realign'; version: string }

export function planDelivery(
  tool: CatalogToolRecord,
  installed: CliToolRecord | undefined,
  failures: CliToolState['deliveryFailures'],
): DeliveryStep | null {
  if (tool.revoked || installed?.revoked || installed?.delisted) return null
  const current = installed?.current ? installed.versions[installed.current] : undefined
  if (installed && current?.source !== 'preset' && current?.source !== 'catalog') return null
  const version = tool.latest
  if (!version) {
    if (tool.source !== 'builtin' || !installed?.autoInstall || !current?.withdrawn ||
        tool.versions.length || tool.unavailableVersions?.length) return null
    const preset = Object.keys(installed.versions).filter(v => installed.versions[v].source === 'preset').sort(orderSemver).pop()
    return preset ? { action: 'activate', version: preset } : null
  }
  const entry = tool.versions.find(v => v.view.version === version)
  if (!entry || failures?.[`${tool.id}@${version}`]?.bundle === entry.bundle.sha256) return null
  if (!installed) return tool.autoInstall && !entry.bundle.nativePlatform ? { action: 'install', version } : null
  // Choosing a JS tool is not consent to start running a native program (or vice versa).
  if (current?.nativePlatform !== entry.bundle.nativePlatform) return null
  const target = installed.versions[version]
  if (!target) return { action: 'install', version }
  if ((target.source !== 'preset' && target.source !== 'catalog') || target.nativePlatform !== entry.bundle.nativePlatform) return null
  if (target.bundle?.sha256 !== entry.bundle.sha256 || target.bundle.revision !== entry.bundle.revision) {
    return { action: 'realign', version }
  }
  return installed.current === version ? null : { action: 'activate', version }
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
  changed: Set<string>,
  retryRefused: boolean,
): Promise<void> {
  for (const tool of tools) {
    const expected = state.tools[tool.id]
    const step = planDelivery(tool, expected, retryRefused ? undefined : state.deliveryFailures)
    if (!step) continue
    const label = `${tool.id}@${step.version}`
    const entry = tool.versions.find(v => v.view.version === step.version)
    try {
      // The installed record does not prove trust under today's keys.
      const local = step.action === 'activate' && (!entry || await catalogSignatureMode() === 'off')
      const applied = local
        ? await setCliToolCurrent(tool.id, step.version, { expected, assertListed: () => assertCatalogTarget(source, tool.id, entry) })
        : await downloadAndRealign(entry!, source, expected ?? null)
      if (!applied) continue
      changed.add(tool.id)
      if (step.action === 'install') result.installed.push({ id: tool.id, version: step.version })
      console.log('[CliCatalog] Applied catalog target', { tool: label, action: step.action, revision: entry?.bundle.revision })
    } catch (error) {
      const code = failureCode(error)
      const isCurrent = () => isCatalogTarget(source, tool.id, entry, !expected)
      const refusal = code && entry ? {
        bundle: entry.bundle.sha256, code, ...(tool.displayName !== tool.id ? { name: tool.displayName } : {}),
      } : null
      try {
        if (!await recordCliDeliveryFailure(tool.id, step.version, refusal, expected ?? null, isCurrent)) continue
        if (!refusal) console.warn('[CliCatalog] Delivered version not installed; retried at the next sync', { tool: label, reason: describe(error) })
      } catch (checkError) {
        console.warn('[CliCatalog] Delivery failed; could not check or record its status', {
          tool: label, reason: describe(error), check: describe(checkError),
        })
      }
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
  await deliver(loaded.source, loaded.tools, before, result, changed, retryRefused)
  // New versions get their flags now, not at the next read.
  if (result.installed.length > 0) for (const id of await applyStatus(loaded.source)) changed.add(id)
  result.changed = changed.size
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
