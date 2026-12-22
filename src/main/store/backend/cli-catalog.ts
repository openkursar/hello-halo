/**
 * CLI tool catalog — the administrator-reviewed command-line tools the primary
 * source offers, merged with what is installed on this device.
 *
 * Primary source only, and only when its handshake declares command-line
 * tools (`features.cliTools`, see server-features.ts): that one switch decides
 * whether anything here reads the network. The catalog and its bundles are
 * read from the source's account-free distribution routes, so no sign-in is
 * involved. Listing the catalog never fetches a bundle; a version is downloaded
 * when the user installs it, or by the delivery pass (cli-catalog-sync.ts),
 * which also brings installed versions up to their current bundle revision.
 * A read sends the previous ETag, so an unchanged catalog costs no body.
 *
 * The catalog (`halo.cli.catalog/2`) names one bundle per JS version or native target:
 * the approved `.hcli` and its skill in one zip (see cli-tools bundle.ts).
 * Apart from browsing during preparation, a successful read applies the catalog's status to installed tools
 * (`applyCatalogStatus`): revocation, delisting of catalog tools it no longer
 * lists and withdrawn versions. Installing re-reads the
 * catalog first and refuses a revoked tool or a version the catalog no longer
 * lists, then hands the downloaded bundle to cli-tools, which checks it
 * against the catalog's reference before anything is published.
 *
 * See DESIGN.md §3.13.
 */

import { getPrimaryRegistry } from '../registry.service'
import { isSemver, meetsMinimumVersion, orderSemver } from '../../../shared/semver'
import { getAdapter } from '../adapters'
import { primaryCliToolsOffer, type CliToolsOffer } from './server-features'
import {
  BUNDLE_MAX_BYTES,
  CliToolError,
  applyCatalogStatus,
  installCatalogBundle,
  realignCatalogBundle,
  isCliToolSnapshotPrepared,
  peekCliToolState,
  prepareForCatalogInstall,
  readCliToolState,
} from '../../services/cli-tools'
import type { BundleReference, CatalogToolStatus, CliToolRecord, CliToolState } from '../../services/cli-tools'
import type {
  CliCatalog,
  CliCatalogErrorCode,
  CliCatalogTool,
  CliCatalogVersion,
  RegistrySource,
} from '../../../shared/store/store-types'
import type { RegistryAdapter } from '../adapters/types'

export const CLI_CATALOG_SCHEMA = 'halo.cli.catalog/2'

const ID_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/
const SHA256_HEX = /^[0-9a-f]{64}$/

/** A refused catalog action; callers branch on `code`, the message is for logs. */
export class CliCatalogError extends Error {
  constructor(readonly code: CliCatalogErrorCode, message: string) {
    super(message)
    this.name = 'CliCatalogError'
  }
}

/** A catalog version with the fields only the main process may see. */
export interface CatalogVersionRecord {
  view: CliCatalogVersion
  /** The version's current delivery bundle. */
  bundle: BundleReference & { url: string }
  /** An existing install of the same revision need not change its storage layout. */
  original?: BundleReference
}

export function matchesInstalledBundle(entry: CatalogVersionRecord, installed?: { revision: number; sha256: string }): boolean {
  return installed?.revision === entry.bundle.revision &&
    (installed.sha256 === entry.bundle.sha256 || installed.sha256 === entry.original?.sha256)
}

export interface CatalogToolRecord {
  id: string
  displayName: string
  source: string
  revoked: boolean
  /** The only installable target on this device; empty when delivery must wait. */
  latest: string
  versions: CatalogVersionRecord[]
  unavailableVersions?: string[]
  deliveryPaused?: boolean
  /** Delivered to every device without asking (see cli-catalog-sync.ts). */
  autoInstall: boolean
}

interface CatalogSnapshot {
  source: string
  validator?: string
  tools: CatalogToolRecord[]
}

let cached: CatalogSnapshot | null = null
let nextRead = 0
let acceptedRead = 0

function sourceKey(source: RegistrySource): string {
  return `${source.id} ${source.url}`
}

function latestCatalog(source: string): CatalogSnapshot | null {
  const primary = getPrimaryRegistry()
  return primary && sourceKey(primary) === source && cached?.source === source ? cached : null
}

/**
 * The primary source's implementation of `method`, bound. Null when there is
 * no enabled primary source or its driver has no such endpoint; whether the
 * source serves it is the handshake's answer (`cliCatalogOffered`).
 */
function primaryEndpoint<M extends 'fetchCliCatalog' | 'downloadCliPackage'>(
  method: M,
): { source: RegistrySource; call: NonNullable<RegistryAdapter[M]> } | null {
  const source = getPrimaryRegistry()
  if (!source) return null
  const adapter = getAdapter(source)
  const call = adapter[method]
  return call ? { source, call: call.bind(adapter) as NonNullable<RegistryAdapter[M]> } : null
}

function currentPlatform(): string {
  return `${process.platform}-${process.arch}`
}

function readString(value: unknown, max = 256): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null
}

function parseBundle(raw: unknown, id: string, version: string): CatalogVersionRecord['bundle'] | null {
  if (!raw || typeof raw !== 'object') return null
  const b = raw as Record<string, unknown>
  const { revision, sha256, size } = b
  const url = readString(b.url, 512)
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) return null
  if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) return null
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > BUNDLE_MAX_BYTES) return null
  if (!url) return null
  return { id, version, revision, sha256, size, url }
}

function parseVersion(raw: unknown, id: string, allowNative: boolean): CatalogVersionRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const v = raw as Record<string, unknown>
  const version = readString(v.version, 64)
  if (!version || !isSemver(version)) return null
  const platforms = Array.isArray(v.platforms)
    ? v.platforms.filter((p): p is string => typeof p === 'string' && p.length <= 64).slice(0, 16)
    : []
  const target = currentPlatform()
  const native = Object.hasOwn(v, 'platformBundles')
  let bundle: CatalogVersionRecord['bundle'] | null
  let original: BundleReference | undefined
  if (native) {
    const variants = v.platformBundles
    if (!allowNative || Object.hasOwn(v, 'bundle') || !platforms.includes(target) || platforms.includes('any')) return null
    if (!variants || typeof variants !== 'object' || Array.isArray(variants) || !Object.hasOwn(variants, target)) return null
    bundle = parseBundle((variants as Record<string, unknown>)[target], id, version)
    if (bundle) bundle.nativePlatform = target
  } else {
    bundle = parseBundle(v.bundle, id, version)
    if (bundle && Object.hasOwn(v, 'asarBundle')) {
      const packed = parseBundle(v.asarBundle, id, version)
      if (packed && packed.revision === bundle.revision && packed.sha256 !== bundle.sha256) {
        original = bundle
        bundle = { ...packed, asar: true }
      } else {
        console.warn('[CliCatalog] Ignored malformed or mismatched archive reference; using original bundle', { tool: id, version })
      }
    }
  }
  if (!bundle) return null
  const commands = Array.isArray(v.commands)
    ? v.commands.filter((c): c is string => typeof c === 'string' && c.length <= 64).slice(0, 32)
    : []
  const auth = (v.auth as Record<string, unknown> | null | undefined)?.method
  const view: CliCatalogVersion = {
    version,
    size: bundle.size,
    platforms,
    supported: platforms.includes('any') || platforms.includes(currentPlatform()),
    commands,
  }
  const minNode = native ? null : readString(v.minNode, 32)
  if (minNode) view.minNode = minNode
  if (v.sideEffects === 'read-only' || v.sideEffects === 'writes') view.sideEffects = v.sideEffects
  if (auth === 'none' || auth === 'env-ref' || auth === 'external-login') view.auth = auth
  const publishedAt = readString(v.publishedAt, 64)
  if (publishedAt) view.publishedAt = publishedAt
  return { view, bundle, ...(original ? { original } : {}) }
}

/** A platform mismatch permits a lower target. A delivery outage does not. */
function deviceTarget(versions: CatalogVersionRecord[], latest: string | null, unavailable?: string[]): string {
  const ceiling = latest && isSemver(latest) ? latest : null
  if (ceiling && unavailable?.includes(ceiling)) return ''
  let best = ''
  for (const { view } of versions) {
    if (!installableHere(view) || (ceiling && orderSemver(view.version, ceiling) > 0)) continue
    if (view.version === ceiling) return ceiling
    if (!best || orderSemver(view.version, best) > 0) best = view.version
  }
  if (unavailable?.some(v => (!ceiling || orderSemver(v, ceiling) <= 0) && (!best || orderSemver(v, best) > 0))) return ''
  return best
}

function parseTool(raw: unknown): CatalogToolRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const t = raw as Record<string, unknown>
  const id = readString(t.id, 128)
  if (!id || !ID_PATTERN.test(id)) return null
  const allowNative = t.source === 'partner' && (t.autoInstall === undefined || t.autoInstall === false)
  const versions = Array.isArray(t.versions)
    ? t.versions.map(v => parseVersion(v, id, allowNative)).filter((v): v is CatalogVersionRecord => v !== null)
    : []
  let unavailableVersions: string[] | undefined
  if (t.unavailableVersions !== undefined) {
    const unavailable = t.unavailableVersions
    if (!allowNative || t.revoked === true || !Array.isArray(unavailable) || unavailable.length > 256 ||
        !unavailable.every(v => typeof v === 'string' && v.length <= 64 && isSemver(v))) {
      console.warn('[CliCatalog] Ignored unavailable versions; invalid list or ineligible tool', { tool: id })
    } else {
      const unique = new Set(unavailable)
      if (unique.size !== unavailable.length || versions.some(v => unique.has(v.view.version))) {
        console.warn('[CliCatalog] Ignored unavailable versions; duplicate or deliverable version', { tool: id })
      } else if (unique.size) unavailableVersions = unavailable
    }
  }
  const latest = readString(t.latest, 64)
  return {
    id,
    displayName: readString(t.displayName) ?? id,
    source: readString(t.source, 32) ?? '',
    revoked: t.revoked === true,
    latest: deviceTarget(versions, latest, unavailableVersions),
    versions,
    ...(unavailableVersions ? { unavailableVersions } : {}),
    ...(latest && unavailableVersions?.includes(latest) ? { deliveryPaused: true } : {}),
    autoInstall: t.source === 'builtin' && t.autoInstall === true,
  }
}

/** Validate a catalog body; malformed tools and versions are dropped, never guessed. */
export function parseCliCatalog(raw: unknown): CatalogToolRecord[] {
  if (!raw || typeof raw !== 'object') throw new CliCatalogError('CLI_CATALOG_INVALID', 'The store returned an invalid CLI catalog')
  const body = raw as Record<string, unknown>
  if (body.schema !== CLI_CATALOG_SCHEMA) throw new CliCatalogError('CLI_CATALOG_INVALID', 'The store returned an unsupported CLI catalog')
  if (!Array.isArray(body.tools)) return []
  const seen = new Set<string>()
  const tools: CatalogToolRecord[] = []
  for (const item of body.tools) {
    const tool = parseTool(item)
    if (!tool || seen.has(tool.id)) continue
    seen.add(tool.id)
    tools.push(tool)
  }
  return tools
}

function toView(tool: CatalogToolRecord, state: CliToolState | null): CliCatalogTool {
  const installed = state?.tools[tool.id]
  return {
    id: tool.id,
    displayName: tool.displayName,
    source: tool.source,
    revoked: tool.revoked,
    latest: tool.latest,
    versions: tool.versions.map(({ view }) => ({ ...view, supported: view.version === tool.latest })),
    installed: installed
      ? {
          current: installed.current,
          versions: Object.keys(installed.versions),
          revoked: installed.revoked,
        }
      : null,
  }
}

/**
 * Whether the primary source offers a CLI catalog: its driver can read one and
 * its handshake declares command-line tools; `unknown` while the handshake
 * cannot be read. Without a capable driver no request is made; the handshake
 * itself is cached by the driver.
 */
export async function cliCatalogOffered(): Promise<CliToolsOffer> {
  return primaryEndpoint('fetchCliCatalog') === null ? 'not-offered' : primaryCliToolsOffer()
}

/** `reuse` answers from the last read of the same source without asking it again. */
async function readCatalog(reuse = false): Promise<CatalogSnapshot | null> {
  const endpoint = primaryEndpoint('fetchCliCatalog')
  if (!endpoint || (await primaryCliToolsOffer()) !== 'offered') return null
  const source = sourceKey(endpoint.source)
  if (reuse && cached?.source === source) return cached
  const requested = cached?.source === source ? cached : undefined
  const read = ++nextRead
  let validator = requested?.validator
  for (;;) {
    const result = await endpoint.call(endpoint.source, validator)
    const primary = getPrimaryRegistry()
    if (!primary || sourceKey(primary) !== source || read < acceptedRead) {
      console.log('[CliCatalog] Discarded obsolete catalog response', { read, acceptedRead })
      return latestCatalog(source)
    }
    if (result.status === 'unchanged') {
      if (!requested || validator === undefined) {
        throw new CliCatalogError('CLI_CATALOG_INVALID', 'The store answered an unconditional CLI catalog read as unchanged')
      }
      // A 304 validates only the snapshot that sent its ETag. Neither racing response can resolve a conflict.
      if (cached !== requested) {
        console.log('[CliCatalog] Catalog changed during revalidation; retrying without an ETag', { read })
        validator = undefined
        continue
      }
    } else if (result.status === 'absent') {
      cached = null
    } else {
      const tools = parseCliCatalog(result.document)
      cached = { source, ...(result.validator ? { validator: result.validator } : {}), tools }
    }
    acceptedRead = read
    return cached
  }
}

/**
 * Fetch the catalog and apply its status to installed tools. Null when the
 * primary source has no catalog endpoint or does not serve one — then nothing
 * is applied, so an unavailable catalog never marks tools delisted.
 */
export async function loadCatalog(): Promise<(CatalogSnapshot & { changed: string[] }) | null> {
  const catalog = await readCatalog()
  if (!catalog) return null
  const changed = await applyStatus(catalog.source)
  const latest = latestCatalog(catalog.source)
  return latest && { ...latest, changed }
}

/** Whether this device can install a listed version: its platform, and the bundled runtime's Node. */
export function installableHere(view: CliCatalogVersion, nodeVersion: string = process.versions.node): boolean {
  return view.supported && (!view.minNode || meetsMinimumVersion(nodeVersion, view.minNode))
}

/** All listed versions count for withdrawal, but only the target can have a pending delivery. */
export function catalogStatusOf(tools: CatalogToolRecord[]): CatalogToolStatus[] {
  return tools.map(tool => ({
    id: tool.id,
    revoked: tool.revoked,
    versions: Object.fromEntries(tool.versions.map(v => [v.view.version, v.bundle.sha256])),
    target: tool.latest,
    ...(tool.unavailableVersions ? { unavailableVersions: tool.unavailableVersions } : {}),
    ...(tool.deliveryPaused ? { deliveryPaused: true } : {}),
    ...(tool.autoInstall ? { autoInstall: true } : {}),
  }))
}

/** A download may outlive a newer read (including a revocation) or a change of source. */
export async function applyStatus(source: string): Promise<string[]> {
  const latest = latestCatalog(source)
  if (!latest) {
    console.log('[CliCatalog] Skipped catalog status; source changed or catalog no longer offered')
    return []
  }
  const changed = await applyCatalogStatus(catalogStatusOf(latest.tools))
  if (changed.length > 0) console.log('[CliCatalog] Catalog status updated for', changed)
  return changed
}

/**
 * The catalog merged with installed state; empty when the store serves none.
 * While the tool store is being prepared this neither waits for it nor applies
 * the catalog's status (installing needs a prepared store), and reuses the last
 * catalog read, since each step of the setup is reported and read again. The
 * view then carries `preparation`, and the read after preparation asks the
 * store again and applies the status.
 */
export async function fetchCliCatalog(): Promise<CliCatalog> {
  if ((await cliCatalogOffered()) !== 'offered') return { tools: [] }
  const peeked = isCliToolSnapshotPrepared() ? null : await peekCliToolState()
  const preparation = peeked?.preparation
  const catalog = await readCatalog(!!preparation)
  if (!catalog) return { tools: [] }
  if (!preparation) await applyStatus(catalog.source)
  const state = preparation ? peeked.state : await readCliToolState()
  // Status-only entries (no approved version) have nothing to offer here.
  const tools = latestCatalog(catalog.source)?.tools ?? []
  const listed = tools.filter(tool => tool.versions.length > 0).map(tool => toView(tool, state))
  return preparation ? { tools: listed, preparation } : { tools: listed }
}

/**
 * The install action can only add a missing tool. Only catalog sync changes
 * an existing installation, even when a client repeats an earlier request.
 */
export async function installCliTool(request: { id: string; version: string }): Promise<CliCatalogTool> {
  return prepareForCatalogInstall(request.id, request.version, (before, preset, signal) => installFirst(request, before, preset, signal))
}

async function installFirst(
  request: { id: string; version: string }, before: CliToolRecord | undefined, preset: BundleReference | undefined, signal: AbortSignal,
): Promise<CliCatalogTool> {
  const catalog = await loadCatalog()
  if (!catalog) throw new CliCatalogError('CLI_NOT_OFFERED', 'This store does not offer CLI tools')
  const tool = catalog.tools.find(t => t.id === request.id)
  if (!tool) throw new CliCatalogError('CLI_NOT_LISTED', 'This CLI tool is not in the store catalog')
  if (tool.revoked) throw new CliCatalogError('CLI_REVOKED', 'This CLI tool has been revoked by an administrator')
  const entry = tool.versions.find(v => v.view.version === request.version)
  if (!entry) throw new CliCatalogError('CLI_VERSION_UNAVAILABLE', 'This CLI version is no longer available from the store')
  if (!installableHere(entry.view)) throw new CliCatalogError('CLI_VERSION_UNSUPPORTED', 'This CLI version does not support this device')
  if (entry.view.version !== tool.latest) throw new CliCatalogError('CLI_VERSION_UNAVAILABLE', 'This version is not the current catalog target')
  if (signal.aborted) throw new CliToolError('NOT_FOUND', 'The tool was removed while reading the catalog')
  if (before) {
    const record = before.versions[request.version]
    if (before.current !== request.version || !matchesInstalledBundle(entry, record?.bundle) ||
        record.nativePlatform !== entry.bundle.nativePlatform) {
      throw new CliToolError('VERSION_CONFLICT', 'An existing installation can only be updated by catalog sync')
    }
    const prepared = entry.original && preset?.sha256 === entry.original.sha256 ? entry.original : entry.bundle
    if (preset && preset.size !== prepared.size) throw new CliToolError('DIGEST_MISMATCH', 'The prepared package size differs from the catalog')
    const state = await readCliToolState()
    assertCatalogTarget(catalog.source, tool.id, entry)
    if (signal.aborted || state?.tools[tool.id]?.installId !== before.installId) throw new CliToolError('NOT_FOUND', 'The installation changed')
    return toView(tool, state)
  }
  await downloadAndInstall(entry, catalog.source, signal)
  // The version was not installed when the catalog was applied above; give it its flags now.
  await applyStatus(catalog.source)
  const state = await readCliToolState()
  return toView(latestCatalog(catalog.source)?.tools.find(t => t.id === request.id) ?? tool, state)
}

interface Delivery {
  bytes: Promise<Uint8Array>
  install?: { signal: AbortSignal; result: Promise<void> }
}

const deliveries = new Map<string, Delivery>()

/** No entry means a built-in fallback after the last catalog version was withdrawn. */
function matchesCatalogTarget(tool: CatalogToolRecord | undefined, entry?: CatalogVersionRecord, firstDelivery = false): boolean {
  if (!tool || tool.revoked || (firstDelivery && !tool.autoInstall)) return false
  if (!entry) return tool.source === 'builtin' && !tool.versions.length && !tool.unavailableVersions?.length
  const ref = entry.bundle
  const listed = tool.versions.find(v => v.view.version === tool.latest)?.bundle
  return !!listed && listed.version === ref.version && listed.sha256 === ref.sha256 && listed.nativePlatform === ref.nativePlatform &&
    listed.revision === ref.revision && listed.size === ref.size && listed.asar === ref.asar
}

export function isCatalogTarget(source: string, id: string, entry?: CatalogVersionRecord, firstDelivery = false): boolean {
  return matchesCatalogTarget(latestCatalog(source)?.tools.find(t => t.id === id), entry, firstDelivery)
}

export function assertCatalogTarget(source: string, id: string, entry?: CatalogVersionRecord, firstDelivery = false): void {
  const tool = latestCatalog(source)?.tools.find(t => t.id === id)
  if (tool?.revoked) throw new CliCatalogError('CLI_REVOKED', 'This CLI tool has been revoked by an administrator')
  if (!matchesCatalogTarget(tool, entry, firstDelivery)) {
    throw new CliCatalogError('CLI_VERSION_UNAVAILABLE', 'This bundle is no longer the catalog target')
  }
}

/** Share bytes across intents, never the right to change an installation. */
function download(entry: CatalogVersionRecord, source: string) {
  const endpoint = primaryEndpoint('downloadCliPackage')
  if (!endpoint || sourceKey(endpoint.source) !== source) throw new CliCatalogError('CLI_NOT_OFFERED', 'This store does not offer CLI tools')
  const { url, ...ref } = entry.bundle
  const assertListed = () => assertCatalogTarget(source, ref.id, entry)
  const key = JSON.stringify([endpoint.source.id, endpoint.source.url, url, ref.id, ref.version, ref.revision, ref.sha256, ref.size, ref.nativePlatform, ref.asar])
  let delivery = deliveries.get(key)
  if (!delivery) {
    delivery = { bytes: endpoint.call(endpoint.source, url, Math.min(ref.size, BUNDLE_MAX_BYTES)) }
    deliveries.set(key, delivery)
  }
  return { key, ref, delivery, assertListed }
}

export async function downloadAndInstall(entry: CatalogVersionRecord, source: string, firstInstall: AbortSignal): Promise<void> {
  const { key, ref, delivery, assertListed } = download(entry, source)
  if (!delivery.install || delivery.install.signal.aborted) {
    const result = delivery.bytes.then(async bytes => {
      await installCatalogBundle(bytes, ref, assertListed, firstInstall)
    }).finally(() => {
      if (delivery.install?.signal === firstInstall) deliveries.delete(key)
    })
    delivery.install = { signal: firstInstall, result }
  }
  return delivery.install.result
}

export async function downloadAndRealign(entry: CatalogVersionRecord, source: string, expected: CliToolRecord | null): Promise<boolean> {
  const { key, ref, delivery } = download(entry, source)
  try {
    return await realignCatalogBundle(await delivery.bytes, ref, expected, () => assertCatalogTarget(source, ref.id, entry, !expected))
  } finally {
    if (!delivery.install) deliveries.delete(key)
  }
}
