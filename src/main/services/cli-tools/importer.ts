/** Package import as one transaction: staging, every package check, support placement, publish and the bundle's records. */

import { randomUUID } from 'crypto'
import { existsSync, promises as fsp } from 'fs'
import { join } from 'path'
import type { CliToolContext } from './context'
import { extractPackageArchive } from './contract/archive'
import { CliToolError, isCliToolError } from './contract/errors'
import { assertManifestSupported, parseCliManifest, type CliManifest } from './contract/manifest'
import { inspectPayload } from './contract/payload'
import { asarDelivery, nativeDelivery, type VerifiedBundle } from './contract/bundle'
import { inspectAsar } from './contract/asar'
import { sha256Sliced } from './contract/zip'
import { ASAR_FILE, matchesArchive, physicalFiles } from './physical-files'
import { inspectNativePayload } from './contract/native'
import {
  assertToolOrigin, dropDeliveryFailure, matchesDeliveryTarget, removeTree, setTreeReadOnly,
  type CliToolRecord, type CliToolSource, type CliToolState, type CliToolVersionRecord,
} from './state'
import {
  assertRealDirectories, assertSupportFiles, BASE_SUPPORT_FILE, placeSupportFiles, supportDigest, supportError,
  supportExpectations, supportPathExists,
} from './support-files'
import { assertSupportPackage, readSupportFiles, readSupportMarker, selectSupport, variantParent } from './support-variants'
import { commitSelection, deleteStoreDir, versionDir } from './lifecycle'
import {
  cliSkillName, hasSkillCopy, pruneSkills, readGuideHead, resolveSkillDescription, splitGuide, storeSkillFiles,
  type CliToolSkillSummary,
} from './skills'

/** What a package would install, read in staging without running any of it. */
export interface PackagePreview {
  id: string
  version: string
  name?: string
  description?: string
  commands: string[]
  platforms: string[]
  minNode?: string
  sideEffects?: CliManifest['sideEffects']
  auth?: NonNullable<CliManifest['auth']>['method']
  archiveSha256: string
  integrity: string
  archiveBytes: number
  payloadBytes: number
  files: number
  /** The skill the package would get before any administrator text. */
  skill: CliToolSkillSummary
}

export interface ImportOptions {
  source: CliToolSource
  /** Expected archive sha256 hex (e.g. from a catalog); mismatch is DIGEST_MISMATCH. */
  expectedArchiveSha256?: string
  /** Expected payload integrity (e.g. from a catalog); mismatch is DIGEST_MISMATCH. */
  expectedIntegrity?: string
  /** Tool id and version the package must declare (e.g. the catalog entry it was fetched for). */
  expectedTool?: { id: string; version: string }
  /** Make the imported version current (default true). */
  activate?: boolean
  /**
   * The verified delivery bundle the archive came from. Its revision and
   * skill are recorded on the version, also when identical content is
   * already installed, which then needs no reinstall.
   */
  bundle?: Pick<VerifiedBundle, 'revision' | 'sha256' | 'skill'>
}

export interface ImportResult {
  id: string
  version: string
  integrity: string
  /** False when the identical content was already installed. */
  installed: boolean
  current: string | null
  previous: string | null
}

/**
 * Extract into `staging` and run every check an import runs: digests,
 * manifest, host support, paths, the pure-JS rule, entries and guide. Files
 * are only read and hashed; nothing in the package is executed.
 */
async function stagePackage(
  ctx: CliToolContext,
  archivePath: string | Uint8Array,
  staging: string,
  options: ImportOptions,
  onStage: (stage: string) => void = () => undefined,
  onLabel: (label: string) => void = () => undefined,
) {
  onStage('extract')
  const packed = asarDelivery(options.bundle)
  const archive = await extractPackageArchive(archivePath, staging, ctx.limits, !!packed)
  if (packed && (packed !== archive.archiveSha256 || (options.source !== 'preset' && options.source !== 'catalog'))) {
    throw new CliToolError('DIGEST_MISMATCH', 'Unverified JavaScript archive delivery')
  }
  if (options.expectedArchiveSha256 && options.expectedArchiveSha256.toLowerCase() !== archive.archiveSha256) {
    throw new CliToolError('DIGEST_MISMATCH', 'package archive digest differs from the expected digest')
  }

  onStage('manifest')
  const manifest = parseCliManifest(await fsp.readFile(join(staging, 'manifest.json'), 'utf-8'))
  const label = `${manifest.id}@${manifest.version}`
  onLabel(label)
  const expected = options.expectedTool
  if (expected && (expected.id !== manifest.id || expected.version !== manifest.version)) {
    throw new CliToolError('PACKAGE_INVALID', `package declares ${label}, expected ${expected.id}@${expected.version}`)
  }
  const native = nativeDelivery(options.bundle)
  if (native && (options.source !== 'catalog' || native.archiveSha256 !== archive.archiveSha256)) {
    throw new CliToolError('SIGNATURE_INVALID', 'native package is not the verified catalog archive')
  }
  assertManifestSupported(manifest, {
    platform: ctx.platform,
    arch: ctx.arch,
    nodeVersion: ctx.runtimeNodeVersion,
  }, native?.platform)

  onStage('payload')
  const payloadDir = join(staging, 'payload')
  const asar = archive.asar
  if (!asar && !existsSync(payloadDir)) throw new CliToolError('PACKAGE_INVALID', 'package has no payload directory')
  const indexed = asar && await inspectAsar(asar.data, { ...ctx.limits, maxEntries: asar.remainingEntries })
  const inspection = indexed ?? (native
    ? await inspectNativePayload(payloadDir, manifest.commands[0].entry, native.platform, ctx.limits.maxExtractedBytes)
    : await inspectPayload(payloadDir))
  if (inspection.integrity !== manifest.integrity) {
    throw new CliToolError('DIGEST_MISMATCH', 'payload content differs from the manifest integrity')
  }
  if (options.expectedIntegrity && options.expectedIntegrity !== inspection.integrity) {
    throw new CliToolError('DIGEST_MISMATCH', 'payload content differs from the expected integrity')
  }
  for (const command of manifest.commands) {
    const present = indexed ? indexed.entries.has(command.entry)
      : (await fsp.lstat(join(payloadDir, command.entry)).catch(() => null))?.isFile()
    if (!present) {
      throw new CliToolError('MANIFEST_INVALID', `entry of command "${command.name}" is not a packaged file`)
    }
  }
  if (manifest.guide) {
    const stat = await fsp.lstat(join(staging, manifest.guide)).catch(() => null)
    if (!stat?.isFile()) throw new CliToolError('MANIFEST_INVALID', 'guide is not a packaged file')
  }
  const identity = asar && { size: asar.data.length, sha256: await sha256Sliced(asar.data) }
  if (asar) await physicalFiles().writeFile(join(staging, ASAR_FILE), asar.data, { flag: 'wx', mode: 0o644 })
  return { archiveSha256: archive.archiveSha256, manifest, inspection, nativePlatform: native?.platform, asar: identity }
}

export async function previewPackage(ctx: CliToolContext, archivePath: string): Promise<PackagePreview> {
  const staging = ctx.path('staging', randomUUID())
  try {
    await fsp.mkdir(staging, { recursive: true })
    const { archiveSha256, manifest, inspection } = await stagePackage(ctx, archivePath, staging, { source: 'user-import' })
    const archiveBytes = (await fsp.stat(archivePath)).size
    const guide = manifest.guide ? await readGuideHead(join(staging, manifest.guide)) : null
    const skill = {
      name: cliSkillName(manifest.commands[0]?.name ?? manifest.id, manifest.id),
      ...resolveSkillDescription({
        package: guide ? splitGuide(guide.text).description : undefined,
        manifest: manifest.description,
        toolName: manifest.name ?? manifest.id,
      }),
    }
    return {
      id: manifest.id,
      version: manifest.version,
      ...(manifest.name ? { name: manifest.name } : {}),
      ...(manifest.description ? { description: manifest.description } : {}),
      commands: manifest.commands.map(c => c.name),
      platforms: manifest.platforms,
      ...(manifest.runtime.minNode ? { minNode: manifest.runtime.minNode } : {}),
      ...(manifest.sideEffects ? { sideEffects: manifest.sideEffects } : {}),
      ...(manifest.auth ? { auth: manifest.auth.method } : {}),
      archiveSha256,
      integrity: inspection.integrity,
      archiveBytes,
      payloadBytes: inspection.bytes,
      files: inspection.files,
      skill,
    }
  } finally {
    await removeTree(staging, ctx.platform).catch(() => undefined)
  }
}

async function verifyNativeCopy(
  ctx: CliToolContext, dir: string, manifest: Pick<CliManifest, 'commands' | 'integrity'>, platform: string,
): Promise<void> {
  const root = join(await fsp.realpath(ctx.root), dir)
  const payload = join(root, 'payload')
  if (await fsp.realpath(payload) !== payload) throw new CliToolError('PATH_UNSAFE', 'linked native installation')
  const entry = manifest.commands[0].entry
  const copy = await inspectNativePayload(payload, entry, platform, ctx.limits.maxExtractedBytes)
  if (copy.integrity !== manifest.integrity) throw new CliToolError('DIGEST_MISMATCH', 'installed executable differs from verified package')
}

export async function importLocked(
  ctx: CliToolContext, archivePath: string | Uint8Array, options: ImportOptions, delivery?: BundleTransaction,
): Promise<ImportResult> {
  const started = Date.now()
  const txid = randomUUID()
  const stagingRoot = ctx.path('staging')
  const staging = join(stagingRoot, txid)
  let stage = 'prepare'
  const clock = new StageClock(started, stage)
  let published: string | null = null
  let label = '(unknown)'
  try {
    // No other import runs in this process, so anything left here is from a crash.
    await clock.time('cleanup', () => removeTree(stagingRoot, ctx.platform))
    await fsp.mkdir(staging, { recursive: true })

    const { archiveSha256, manifest, inspection, nativePlatform, asar } = await stagePackage(ctx, archivePath, staging, options, s => {
      stage = clock.enter(s)
    }, l => {
      label = l
    })

    stage = clock.enter('publish')
    const state = delivery?.state ?? await ctx.readState()
    const tool: CliToolRecord = state.tools[manifest.id] ?? { current: null, revoked: false, versions: {} }
    assertToolOrigin(tool, options.source, manifest.version)
    const existing = tool.versions[manifest.version]
    const activate = options.activate !== false
    if (existing) {
      if (existing.integrity !== inspection.integrity || existing.nativePlatform !== nativePlatform ||
          (nativePlatform && existing.archiveSha256 !== archiveSha256)) {
        throw new CliToolError(
          'VERSION_CONFLICT',
          `${label} is already installed with different content; publish a new version instead`
        )
      }
      if (nativePlatform) await verifyNativeCopy(ctx, existing.dir, manifest, nativePlatform)
      else if (delivery && activate && tool.current !== manifest.version) await verifyInstalledJs(ctx, existing)
      else {
        stage = clock.enter('support')
        await selectSupport(ctx, existing)
      }
      await clock.time('cleanup', () => physicalFiles().rm(staging, { recursive: true, force: true }))
      stage = clock.enter('bundle')
      const result = await updateInstalled(ctx, delivery ?? { state }, manifest.id, manifest.version, activate, options.bundle)
      ctx.log.log('[CliTools] Import matched an installed version', {
        tool: label, current: tool.current, ...(options.bundle ? { revision: options.bundle.revision } : {}),
        ms: Date.now() - started, stages: clock.stop(),
      })
      return result
    }

    const dirRel = versionDir(manifest.id, manifest.version, inspection.integrity, nativePlatform ? archiveSha256 : undefined, asar?.sha256)
    const target = ctx.path(dirRel)
    let baseSupportDigest: string | undefined
    if (!nativePlatform) stage = clock.enter('support')
    const files = nativePlatform ? [] : await readSupportFiles(ctx)
    if (state.pendingCleanup?.includes(dirRel) && (files.length ? await supportPathExists(target) : existsSync(target))) {
      if (nativePlatform) {
        await verifyNativeCopy(ctx, dirRel, manifest, nativePlatform)
      } else {
        if (files.length) await assertSupportPackage(join(await fsp.realpath(ctx.root), dirRel), { commands: manifest.commands, asar })
        const marker = join(target, BASE_SUPPORT_FILE)
        if (files.length && await supportPathExists(marker)) baseSupportDigest = await readSupportMarker(marker)
        else if (!files.length && existsSync(marker)) baseSupportDigest = (await fsp.readFile(marker, 'utf-8')).trim()
      }
      await clock.time('cleanup', () => physicalFiles().rm(staging, { recursive: true, force: true }))
    } else {
      if (files.length > 0) {
        const expected = supportExpectations(files)
        const canonicalRoot = ctx.canonicalRoot ??= await fsp.realpath(ctx.root)
        const canonicalStaging = join(canonicalRoot, 'staging', txid)
        await assertRealDirectories(canonicalStaging)
        await placeSupportFiles(canonicalStaging, files, ctx.log)
        await assertSupportFiles({ root: canonicalStaging, files: expected })
        baseSupportDigest = supportDigest(expected)
        await fsp.writeFile(join(staging, BASE_SUPPORT_FILE), baseSupportDigest, { flag: 'wx', mode: 0o444 })
        await fsp.mkdir(join(canonicalRoot, 'store', manifest.id), { recursive: true })
        await assertRealDirectories(join(canonicalRoot, 'store', manifest.id))
        if (await supportPathExists(target)) throw supportError()
      }
      stage = clock.enter('publish')
      await fsp.mkdir(ctx.path('store', manifest.id), { recursive: true })
      if (nativePlatform) {
        const parent = join(await fsp.realpath(ctx.root), 'store', manifest.id)
        if (await fsp.realpath(parent) !== parent || (await supportPathExists(target) && !(await fsp.lstat(target)).isDirectory())) {
          throw new CliToolError('PATH_UNSAFE', 'invalid native installation directory')
        }
      }
      // Nothing refers to the target until state.json is written below.
      await deleteStoreDir(ctx, dirRel)
      await fsp.rename(staging, target)
      published = target
      await setTreeReadOnly(target, true, ctx.platform)
      if (nativePlatform && ctx.platform !== 'win32') {
        await fsp.chmod(join(target, 'payload', manifest.commands[0].entry), 0o555)
      }
    }

    const previous = tool.current
    tool.versions[manifest.version] = {
      integrity: inspection.integrity,
      archiveSha256,
      dir: dirRel,
      source: options.source,
      ...(delivery?.automatic && options.source === 'catalog' && (published || ctx.retiredCopies?.has(dirRel))
        ? { autoCached: true as const } : {}),
      importedAt: new Date().toISOString(),
      commands: manifest.commands.map(c => ({ name: c.name, entry: c.entry })),
      ...(nativePlatform ? { nativePlatform } : {}),
      ...(asar ? { asar } : {}),
      ...(baseSupportDigest ? { baseSupportDigest } : {}),
      ...(manifest.runtime.minNode ? { minNode: manifest.runtime.minNode } : {}),
      ...(manifest.guide ? { guide: manifest.guide } : {}),
      ...(manifest.sideEffects ? { sideEffects: manifest.sideEffects } : {}),
      ...(manifest.auth ? { auth: manifest.auth.method } : {}),
      ...(manifest.name ? { name: manifest.name } : {}),
      ...(manifest.description ? { description: manifest.description } : {}),
    }
    if (!published && !nativePlatform) {
      if (delivery) await verifyInstalledJs(ctx, tool.versions[manifest.version])
      else await selectSupport(ctx, tool.versions[manifest.version])
    }
    stage = clock.enter('bundle')
    if (options.bundle) await applyBundle(ctx, label, tool.versions[manifest.version], options.bundle)
    // Reinstalling content a pending cleanup still lists must not lose it later.
    if (state.pendingCleanup) {
      state.pendingCleanup = state.pendingCleanup.filter(d => d !== dirRel)
      if (state.pendingCleanup.length === 0) delete state.pendingCleanup
    }
    dropDeliveryFailure(state, label)
    state.tools[manifest.id] = tool
    stage = clock.enter('state')
    delivery?.assertListed?.()
    if (activate || tool.current === null) await commitSelection(ctx, state, manifest.id, manifest.version)
    else await ctx.writeState(state)
    ctx.retiredCopies?.delete(dirRel)
    published = null
    if (options.bundle) await pruneSkills(ctx, state)

    ctx.log.log('[CliTools] Imported package', {
      tool: label,
      source: options.source,
      files: inspection.files,
      bytes: inspection.bytes,
      current: tool.current,
      ms: Date.now() - started,
      stages: clock.stop(),
    })
    return {
      id: manifest.id, version: manifest.version, integrity: inspection.integrity,
      installed: true, current: tool.current, previous,
    }
  } catch (error) {
    const err = stage === 'support' ? supportError() : error
    if (published) {
      // State was not updated, so nothing references the new directory.
      await removeTree(published, ctx.platform).catch(() => undefined)
    }
    if (existsSync(staging)) await removeTree(staging, ctx.platform).catch(() => undefined)
    ctx.log.error('[CliTools] Import failed; installed versions unchanged', {
      tool: label,
      stage,
      code: isCliToolError(err) ? err.code : 'UNEXPECTED',
      message: err instanceof Error ? err.message : String(err),
    })
    throw err
  }
}

interface BundleTransaction {
  state: CliToolState
  automatic?: boolean
  firstInstall?: AbortSignal
  /** The catalog can change during verification, even inside the store queue. */
  assertListed?: () => void
}

async function verifyInstalledJs(ctx: CliToolContext, record: CliToolVersionRecord): Promise<void> {
  const base = await fsp.realpath(ctx.root)
  const support = await selectSupport(ctx, record)
  const runtimeRoot = support.supportVariant && support.supportDigest
    ? join(base, variantParent(record.dir), support.supportDigest)
    : join(base, record.dir)
  if (!support.supportCheck) await assertSupportPackage(runtimeRoot, record)
  const valid = record.asar ? await matchesArchive(runtimeRoot, record.asar)
    : (await inspectPayload(join(runtimeRoot, 'payload'))).integrity === record.integrity
  if (!valid) {
    throw new CliToolError('DIGEST_MISMATCH', 'Installed JS files differ from the verified package')
  }
}

export async function verifyInstalledPreset(ctx: CliToolContext, id: string, version: string, record: CliToolVersionRecord): Promise<void> {
  if (!existsSync(ctx.runtimePath)) throw new CliToolError('RUNTIME_MISSING', 'Tool runtime not found')
  await verifyInstalledJs(ctx, record)
  const manifest = parseCliManifest(await fsp.readFile(ctx.path(record.dir, 'manifest.json'), 'utf8'))
  assertManifestSupported(manifest, { platform: ctx.platform, arch: ctx.arch, nodeVersion: ctx.runtimeNodeVersion })
  if (manifest.id !== id || manifest.version !== version || manifest.integrity !== record.integrity ||
      manifest.commands.length !== record.commands.length || manifest.commands.some(({ name, entry }, i) =>
        name !== record.commands[i].name || entry !== record.commands[i].entry)) {
    throw new CliToolError('DIGEST_MISMATCH', 'Built-in manifest differs from the installed copy')
  }
  if (record.skill && !(await hasSkillCopy(ctx, record.skill))) throw new CliToolError('DIGEST_MISMATCH', 'Stored skill is damaged')
}

/** Reuse only the verified local target; never activate an unrelated or damaged copy. */
export async function activateDeliveryLocked(
  ctx: CliToolContext, id: string, version: string, expected: CliToolRecord, assertListed: () => void,
): Promise<boolean> {
  const state = await ctx.readState()
  const tool = state.tools[id]
  const record = tool?.versions[version]
  if (!record || !matchesDeliveryTarget(tool, version, expected)) {
    ctx.log.log('[CliTools] Skipped activation; installation, selection or catalog status changed', { tool: `${id}@${version}` })
    return false
  }
  if (record.nativePlatform) {
    if (record.nativePlatform !== `${ctx.platform}-${ctx.arch}`) throw new CliToolError('PLATFORM_UNSUPPORTED', 'Native target differs from host')
    await verifyNativeCopy(ctx, record.dir, record, record.nativePlatform)
  } else {
    await verifyInstalledJs(ctx, record)
  }
  if (record.skill && !(await hasSkillCopy(ctx, record.skill))) throw new CliToolError('DIGEST_MISMATCH', 'Stored skill is damaged')
  assertListed()
  dropDeliveryFailure(state, `${id}@${version}`)
  await commitSelection(ctx, state, id, version)
  return true
}

export async function realignBundleLocked(
  ctx: CliToolContext, bundle: VerifiedBundle, expected: CliToolRecord | null, assertListed?: () => void,
): Promise<boolean> {
  const state = await ctx.readState()
  const { id, version } = bundle
  const current = expected?.current ? expected.versions[expected.current] : undefined
  if (current?.nativePlatform !== nativeDelivery(bundle)?.platform || !matchesDeliveryTarget(state.tools[id], version, expected)) {
    ctx.log.log('[CliTools] Skipped delivery; installation, selection or catalog status changed', { tool: `${id}@${version}` })
    return false
  }
  await importBundleLocked(ctx, bundle, 'catalog', true, { state, automatic: true, assertListed })
  return true
}

export async function importBundleLocked(
  ctx: CliToolContext, bundle: VerifiedBundle, source: 'preset' | 'catalog', activate: boolean,
  delivery: BundleTransaction,
): Promise<ImportResult> {
  const installed = delivery.state.tools[bundle.id]
  assertToolOrigin(installed, source, bundle.version)
  const prior = installed?.versions[bundle.version]?.bundle
  if (delivery.firstInstall) {
    if (delivery.firstInstall.aborted) throw new CliToolError('NOT_FOUND', 'The tool was removed during installation')
    if (installed) {
      delivery.assertListed?.()
      if (installed.current !== bundle.version || prior?.sha256 !== bundle.sha256 || prior.revision !== bundle.revision) {
        throw new CliToolError('VERSION_CONFLICT', 'An existing installation can only be updated by catalog sync')
      }
      return { id: bundle.id, version: bundle.version, integrity: installed.versions[bundle.version].integrity,
        installed: false, current: installed.current, previous: installed.current }
    }
  }
  if (source === 'preset' && prior && prior.revision > bundle.revision) {
    if (installed.versions[bundle.version].autoCached) {
      delete installed.versions[bundle.version].autoCached
      await ctx.writeState(delivery.state)
    }
    ctx.log.log('[CliTools] Kept newer installed bundle revision', { tool: `${bundle.id}@${bundle.version}`, revision: prior.revision })
    return { id: bundle.id, version: bundle.version, integrity: installed.versions[bundle.version].integrity,
      installed: false, current: installed.current, previous: installed.current }
  }
  const reused = await reuseInstalledBundle(ctx, delivery, bundle, source, activate)
  if (reused) return reused
  return importLocked(ctx, bundle.hcli, {
    source,
    expectedArchiveSha256: bundle.cli.archiveSha256,
    expectedIntegrity: bundle.cli.integrity,
    expectedTool: { id: bundle.id, version: bundle.version },
    activate,
    bundle,
  }, delivery)
}

async function updateInstalled(
  ctx: CliToolContext, delivery: BundleTransaction, id: string, version: string, activate: boolean, bundle: ImportOptions['bundle'],
): Promise<ImportResult> {
  const { state, assertListed } = delivery
  const tool = state.tools[id]
  const record = tool.versions[version]
  const previous = tool.current
  const label = `${id}@${version}`
  const changed = bundle ? await applyBundle(ctx, label, record, bundle) : false
  const recovered = !!bundle && state.deliveryFailures?.[label]?.bundle === bundle.sha256 && dropDeliveryFailure(state, label)
  const keep = !delivery.automatic && record.autoCached
  if (keep) delete record.autoCached
  assertListed?.()
  if (activate && previous !== version) await commitSelection(ctx, state, id, version)
  else if (changed || keep || recovered) await ctx.writeState(state)
  if (changed) await pruneSkills(ctx, state)
  return { id, version, integrity: record.integrity, installed: false, current: tool.current, previous }
}

async function reuseInstalledBundle(
  ctx: CliToolContext, delivery: BundleTransaction, bundle: VerifiedBundle, source: 'preset' | 'catalog', activate: boolean,
): Promise<ImportResult | null> {
  const { state } = delivery
  const { id, version } = bundle
  const tool = state.tools[id]
  const record = tool?.versions[version]
  if (!tool || !record || (record.source !== 'preset' && record.source !== 'catalog')) return null
  const native = nativeDelivery(bundle)
  if (native) {
    // Only the exact archive already checked on this host can skip a second extraction.
    if (source !== 'catalog' || record.source !== 'catalog' || native.platform !== `${ctx.platform}-${ctx.arch}` ||
        native.platform !== record.nativePlatform || native.archiveSha256 !== record.archiveSha256 ||
        record.integrity !== bundle.cli.integrity || state.pendingCleanup?.includes(record.dir)) return null
    await verifyNativeCopy(ctx, record.dir, record, native.platform)
    return updateInstalled(ctx, delivery, id, version, activate, bundle)
  }
  if (record.nativePlatform) return null
  if (record.bundle?.sha256 !== bundle.sha256 || record.bundle.revision !== bundle.revision) return null
  if (record.integrity !== bundle.cli.integrity || record.skill?.sha256 !== bundle.skill?.sha256) return null
  if (activate && tool.current !== bundle.version) return null
  if (state.pendingCleanup?.includes(record.dir) || !existsSync(ctx.path(...record.dir.split('/')))) return null
  if (record.skill && !(await hasSkillCopy(ctx, record.skill))) return null
  delivery.assertListed?.()
  const label = `${id}@${version}`
  const recovered = state.deliveryFailures?.[label]?.bundle === bundle.sha256 && dropDeliveryFailure(state, label)
  const keep = record.autoCached && !delivery.automatic
  if (keep) delete record.autoCached
  if (keep || recovered) await ctx.writeState(state)
  return {
    id: bundle.id, version: bundle.version, integrity: record.integrity,
    installed: false, current: tool.current, previous: tool.current,
  }
}

/** Milliseconds an import spent per stage, for its log line; cleanup is counted on its own. */
class StageClock {
  private readonly spent: Record<string, number> = {}
  private since: number

  constructor(started: number, private name: string) {
    this.since = started
  }

  enter(name: string): string {
    this.close()
    this.name = name
    return name
  }

  async time<T>(name: string, task: () => Promise<T>): Promise<T> {
    const resume = this.name
    this.enter(name)
    try {
      return await task()
    } finally {
      this.enter(resume)
    }
  }

  stop(): Record<string, number> {
    this.close()
    return this.spent
  }

  private close(): void {
    const now = Date.now()
    this.spent[this.name] = (this.spent[this.name] ?? 0) + now - this.since
    this.since = now
  }
}

/**
 * Record a verified bundle on a preset or catalog version: its revision,
 * and its skill (stored first) or none. True when the record changed.
 */
async function applyBundle(
  ctx: CliToolContext,
  label: string,
  record: CliToolVersionRecord,
  bundle: NonNullable<ImportOptions['bundle']>,
): Promise<boolean> {
  if (record.source !== 'preset' && record.source !== 'catalog') {
    ctx.log.log('[CliTools] Bundle skill not applied to a version the user installed', { tool: label })
    return false
  }
  if (bundle.skill) await storeSkillFiles(ctx, bundle.skill)
  const before = JSON.stringify([record.bundle, record.skill])
  record.bundle = { revision: bundle.revision, sha256: bundle.sha256 }
  if (bundle.skill) record.skill = { sha256: bundle.skill.sha256, files: bundle.skill.files.size, source: bundle.skill.source }
  else delete record.skill
  return JSON.stringify([record.bundle, record.skill]) !== before
}
